import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { AppError, commentRange, diffLines, hostLine, placeComment, placeRange } from "@meatfirewall/shared"
import { parseContextComment } from "../../src/publish/import.ts"
import { HEAD, World, diffOf } from "./fakes.ts"
import { FAKE } from "../../../../fixtures/5A/secrets.ts"

const DIFF = ["-gone", "+first", " same", "+last"]
/** Someone else's PR, approved. */
function reviewer(): World {
  const w = new World()
  w.github.login = "reviewer"
  w.addFile("src/a.ts", ...DIFF)
  w.verdict("src/a.ts", "approved")
  return w
}
const fails = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(
    () => undefined,
    (e) => e,
  )
  expect(err?.code).toBe(code)
}

describe("which line a comment belongs to", () => {
  const lines = diffLines(diffOf("a", ...DIFF))
  test("numbers both sides as the diff does", () => {
    expect(lines.map((l) => [l.row, l.side, l.line, l.text])).toEqual([
      [4, "old", 1, "gone"],
      [5, "new", 1, "first"],
      [6, "new", 2, "same"],
      [7, "new", 3, "last"],
    ])
  })
  test("follows its line, and is never put on a guess", () => {
    expect(placeComment(lines, { side: "new", line: 3, quote: "last" })?.row).toBe(7)
    expect(placeComment(lines, { side: "new", line: 90, quote: "last" })?.row).toBe(7)
    expect(placeComment(lines, { side: "old", line: 1, quote: "gone" })?.row).toBe(4)
    expect(placeComment(lines, { side: "new", line: 3, quote: "rewritten" })).toBeUndefined()
    expect(placeComment(lines, { side: "new", line: 3 })?.row).toBe(7)
    const twice = diffLines(diffOf("a", "+}", "+x", "+}"))
    expect(placeComment(twice, { side: "new", line: 9, quote: "}" })).toBeUndefined()
    expect(placeComment(twice, { side: "new", line: 3, quote: "}" })?.line).toBe(3)
  })
  test("finds an unchanged line by its old number, as a host may give it", () => {
    expect(hostLine(lines, { side: "old", line: 2 })?.row).toBe(6)
    expect(hostLine(lines, { side: "old", line: 1 })?.row).toBe(4)
    expect(hostLine(lines, { side: "new", line: 3 })?.row).toBe(7)
    expect(hostLine(lines, { side: "new", line: 40 })).toBeUndefined()
  })
})

describe("comments in a review", () => {
  test("go out on their lines with an approval, once", async () => {
    const w = reviewer()
    w.comment("src/a.ts", 8, "last", "Why last?")
    w.comment("src/a.ts", 1, "gone", "Still used?", { side: "old" })
    const shown = await w.planned()
    await w.publish.submitReview(shown)
    expect(w.github.reviews).toEqual([
      {
        event: "APPROVE",
        body: "Looks right",
        commitSha: HEAD,
        comments: [
          { path: "src/a.ts", side: "new", line: 3, body: "Why last?" },
          { path: "src/a.ts", side: "old", line: 1, body: "Still used?" },
        ],
      },
    ])
    expect(w.store.lineComments.every((c) => c.sentAt)).toBe(true)
    expect((await w.publish.plan(w.input)).comments).toEqual([])
    // The same summary with something new to say is another review.
    w.comment("src/a.ts", 2, "same", "One more")
    await w.publish.submitReview(await w.planned())
    expect(w.github.reviews[1]!.comments).toHaveLength(1)
  })

  test("one written after the plan was shown is not sent unseen", async () => {
    const w = reviewer()
    const shown = await w.planned()
    w.comment("src/a.ts", 3, "last", "Late")
    await fails(w.publish.submitReview(shown), "conflict")
    expect(w.github.writes).toEqual([])
  })

  test("one whose code is gone is in the text, not on another line", async () => {
    const w = reviewer()
    w.comment("src/a.ts", 3, "rewritten", "Is this right?")
    const plan = await w.publish.plan(w.input)
    expect(plan.comments).toMatchObject([{ placed: false }])
    expect(plan.body).toContain("- `src/a.ts`, line 3: Is this right?")
    await w.publish.submitReview(await w.planned())
    expect(w.github.reviews[0]!.comments).toBeUndefined()
    expect(w.store.lineComments[0]!.sentAt).toBeNumber()
  })

  test("on GitLab they are on their lines too, with a suggestion as GitLab writes it", async () => {
    const w = reviewer()
    w.store.pr.url = "https://gitlab.com/acme/app/-/merge_requests/7"
    w.comment("src/a.ts", 3, "last", "Why last?\n/merge\n```suggestion\nfirst\n```")
    const plan = await w.publish.plan(w.input)
    expect(plan.comments[0]).toMatchObject({ placed: true, body: "Why last?\n\\/merge\n```suggestion:-0+0\nfirst\n```" })
    expect(plan.body).not.toContain("Why last?")
  })

  test("secrets and local paths stay here, unless a secret is kept on purpose", async () => {
    const w = reviewer()
    w.comment("src/a.ts", 3, "last", `see /Users/zzauthor/work/app/src/a.ts, key ${FAKE.github}`)
    const plan = await w.publish.plan(w.input)
    expect(plan.secrets).toHaveLength(1)
    expect(plan.comments[0]!.body).toContain("see src/a.ts")
    expect(JSON.stringify(plan)).not.toContain(FAKE.github)
    expect((await w.publish.plan({ ...w.input, keepSecrets: [plan.secrets[0]!.id] })).comments[0]!.body).toContain(FAKE.github)
  })

  test("a refused review leaves them to be sent again", async () => {
    const w = reviewer()
    w.comment("src/a.ts", 3, "last", "Why last?")
    w.github.submitError = new AppError("github", "no", { status: 422 })
    await fails(w.publish.submitReview(await w.planned()), "github")
    expect(w.store.lineComments[0]!.sentAt).toBeUndefined()
  })
})

describe("the author's comments", () => {
  test("travel in the context, readable and for the app", async () => {
    const w = World.ready()
    w.comment("src/a.ts", 1, "hello", `Look here <img> @bob ${FAKE.github}`)
    w.addFile(".env", "+KEY=value")
    w.verdict(".env", "approved")
    w.comment(".env", 1, "KEY=value", "New key")
    const { preview } = await w.previewAndPublish()
    expect(preview.body).toContain("Comments by the author")
    expect(preview.body).not.toContain("<img>")
    expect(preview.body).not.toContain(FAKE.github)
    expect(preview.body).not.toContain("KEY=value")
    expect(parseContextComment(preview.body)!.files["src/a.ts"]!.comments).toMatchObject([{ side: "new", line: 1, quote: "hello" }])

    w.github.login = "reviewer"
    await w.remote.importContext("acme-app-7")
    expect(w.remote.forReviewer("acme-app-7")!.comments).toMatchObject([
      { path: "src/a.ts", line: 1, quote: "hello" },
      { path: ".env", line: 1, body: "New key" },
    ])
  })

  const said = (w: World) => w.github.reviews.flatMap((r) => r.comments ?? [])

  test("go on their lines too, in one review after the context, and only once", async () => {
    const w = World.ready()
    w.comment("src/a.ts", 9, "hello", "Start here")
    w.comment("src/a.ts", 1, "rewritten", "Gone")
    const { preview, result } = await w.previewAndPublish()
    expect(preview.comments).toMatchObject([{ line: 1, placed: true }, { placed: false }])
    expect(preview.body).toContain("Gone")
    expect(w.github.writes).toEqual(["create", "minimize", "review"])
    expect(w.github.reviews[0]).toMatchObject({
      event: "COMMENT",
      commitSha: HEAD,
      comments: [{ path: "src/a.ts", side: "new", line: 1, body: "Start here" }],
    })
    expect(result).toMatchObject({ posted: 1 })
    expect(result.commentsError).toBeUndefined()
    expect(w.store.lineComments.map((c) => Boolean(c.sentAt)).sort()).toEqual([false, true])
    const next = await w.previewAndPublish({ note: "More" })
    expect(next.preview.comments).toMatchObject([{ body: "Gone" }])
    expect(next.preview.body).toContain("Start here")
    expect(said(w)).toHaveLength(1)
  })

  test("a review that may have arrived is looked up, not repeated", async () => {
    const w = World.ready()
    w.comment("src/a.ts", 1, "hello", "Start here")
    w.github.submitError = new AppError("timeout", "slow", { maybeApplied: true })
    const first = await w.previewAndPublish()
    expect(first.result).toMatchObject({ resolved: true, posted: 0, commentsError: "slow" })
    expect(w.store.lineComments[0]!.sentAt).toBeUndefined()
    w.github.submitError = undefined
    // It did arrive.
    w.github.land(first.preview.comments)
    expect((await w.previewAndPublish()).result).toMatchObject({ posted: 1 })
    expect(w.github.reviews).toEqual([])
    expect(w.store.lineComments[0]!.sentAt).toBeNumber()
  })

  test("the same words from someone else, or on another line, do not count as posted", async () => {
    const w = World.ready()
    w.comment("src/a.ts", 1, "hello", "Start here")
    w.github.land([
      { path: "src/a.ts", side: "new", line: 5, body: "Start here" },
      { path: "src/a.ts", side: "new", line: 1, body: "Start here" },
    ])
    w.github.threadList[1]!.comments[0]!.author = "stranger"
    await w.previewAndPublish()
    expect(said(w)).toHaveLength(1)
  })

  test("nothing is posted on lines when what is there cannot be read", async () => {
    const w = World.ready()
    w.comment("src/a.ts", 1, "hello", "Start here")
    w.github.threadsError = new AppError("network", "no route")
    const { result } = await w.previewAndPublish()
    expect(result).toMatchObject({ posted: 0, commentsError: "no route" })
    expect(w.github.writes).toEqual(["create", "minimize"])
  })

  test("one written after the preview stops the upload, and secrets stay out of the lines", async () => {
    const w = World.ready()
    w.comment("src/a.ts", 1, "hello", `key ${FAKE.github}`)
    const { preview } = await w.previewAndPublish()
    expect(preview.secrets).toHaveLength(1)
    expect(JSON.stringify(w.github.reviews)).not.toContain(FAKE.github)
    expect(w.store.lineComments[0]!.sentBody).toBe(preview.comments[0]!.body)

    const late = World.ready()
    const shown = await late.publish.contextPreview(late.previewInput())
    late.comment("src/a.ts", 1, "hello", "Late")
    await fails(late.publish.publishContext({ ...late.previewInput(), expectedHeadSha: HEAD, previewHash: shown.previewHash }), "conflict")
    expect(late.github.writes).toEqual([])
  })

  test("on GitLab they are posted on their lines, without a text of their own", async () => {
    const w = World.ready()
    w.store.pr.url = "https://gitlab.com/acme/app/-/merge_requests/7"
    w.comment("src/a.ts", 1, "hello", "Start here")
    const { preview, result } = await w.previewAndPublish()
    expect(preview.comments).toMatchObject([{ placed: true }])
    expect(result.posted).toBe(1)
    expect(w.github.reviews).toMatchObject([{ event: "COMMENT", body: "" }])
  })

  test("nonsense in a context is dropped", () => {
    const w = World.ready()
    const body = (comments: unknown) =>
      `<!-- meatfirewall:context v1 -->\n\`\`\`meatfirewall-context\n${JSON.stringify({ v: 1, tool: "meatfirewall", pr: w.store.pr.url, createdAt: 1, sessions: [], qa: [], files: { a: { hash: "x", comments } } })}\n\`\`\`\n`
    expect(
      parseContextComment(
        body([
          { side: "up", line: 1, body: "x" },
          { side: "new", line: -1, body: "x" },
          { side: "new", line: 2, body: "ok" },
        ]),
      )!.files.a!.comments,
    ).toEqual([{ side: "new", line: 2, body: "ok" }])
    expect(parseContextComment(body("no"))!.files.a!.comments).toBeUndefined()
  })
})

describe("comments on several lines", () => {
  const lines = diffLines(diffOf("a", " one", "-old", "+two", " three", " four"))
  const row = (n: number) => lines.find((l) => l.side === "new" && l.line === n)!
  test("are about what was selected, on one side and without a gap", () => {
    expect(commentRange([lines[0]!, lines[1]!, row(2)]).map((l) => l.line)).toEqual([1, 2])
    expect(commentRange([lines[1]!]).map((l) => l.side)).toEqual(["old"])
    expect(commentRange([row(1), row(3), row(4)]).map((l) => l.line)).toEqual([3, 4])
    expect(commentRange([])).toEqual([])
  })
  test("follow their code as a whole, or are not placed", () => {
    const at = (startLine: number, line: number, quote?: string) =>
      placeRange(lines, { side: "new", startLine, line, quote })?.map((l) => l.line)
    expect(at(2, 3, "two\nthree")).toEqual([2, 3])
    expect(at(12, 13, "two\nthree")).toEqual([2, 3])
    expect(at(2, 3, "two\nchanged")).toBeUndefined()
    expect(at(2, 3)).toEqual([2, 3])
    expect(at(4, 9)).toBeUndefined()
    expect(at(9, 2, "two")).toBeUndefined()
  })
  test("go out with both ends, and a suggestion as it was written", async () => {
    const w = reviewer()
    const body = "```suggestion\nfirst!\nsame\n```"
    w.comment("src/a.ts", 2, "first\nsame", body, { startLine: 1 })
    w.comment("src/a.ts", 9, "gone\nboth", "Elsewhere", { startLine: 8 })
    const plan = await w.publish.plan(w.input)
    expect(plan.body).toContain("`src/a.ts`, lines 8 to 9: Elsewhere")
    await w.publish.submitReview(await w.planned())
    expect(w.github.reviews[0]!.comments).toEqual([{ path: "src/a.ts", side: "new", startLine: 1, line: 2, body }])
  })
})
