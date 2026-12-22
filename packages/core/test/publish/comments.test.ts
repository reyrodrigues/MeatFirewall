import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { diffLines, placeComment } from "@meatfirewall/shared"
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
  const err = await p.then(() => undefined, (e) => e)
  expect(err?.code).toBe(code)
}

describe("which line a comment belongs to", () => {
  const lines = diffLines(diffOf("a", ...DIFF))
  test("numbers both sides as the diff does", () => {
    expect(lines.map((l) => [l.row, l.side, l.line, l.text])).toEqual([[4, "old", 1, "gone"], [5, "new", 1, "first"], [6, "new", 2, "same"], [7, "new", 3, "last"]])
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
})

describe("comments in a review", () => {
  test("go out on their lines with an approval, once", async () => {
    const w = reviewer()
    w.comment("src/a.ts", 8, "last", "Why last?")
    w.comment("src/a.ts", 1, "gone", "Still used?", { side: "old" })
    const shown = await w.planned()
    await w.publish.submitReview(shown)
    expect(w.github.reviews).toEqual([{ event: "APPROVE", body: "Looks right", commitSha: HEAD, comments: [
      { path: "src/a.ts", side: "new", line: 3, body: "Why last?" },
      { path: "src/a.ts", side: "old", line: 1, body: "Still used?" },
    ] }])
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

  test("on GitLab all of them are in the text", async () => {
    const w = reviewer()
    w.store.pr.url = "https://gitlab.com/acme/app/-/merge_requests/7"
    w.comment("src/a.ts", 3, "last", "Why last?")
    const plan = await w.publish.plan(w.input)
    expect(plan.comments[0]!.placed).toBe(false)
    expect(plan.body).toContain("Why last?")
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
    const { AppError } = await import("@meatfirewall/shared")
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
    // Still theirs to change: the next upload replaces this one.
    expect(w.store.lineComments[0]!.sentAt).toBeUndefined()

    w.github.login = "reviewer"
    await w.remote.importContext("acme-app-7")
    expect(w.remote.forReviewer("acme-app-7")!.comments).toMatchObject([{ path: "src/a.ts", line: 1, quote: "hello" }, { path: ".env", line: 1, body: "New key" }])
  })

  test("nonsense in a context is dropped", () => {
    const w = World.ready()
    const body = (comments: unknown) => `<!-- meatfirewall:context v1 -->\n\`\`\`meatfirewall-context\n${JSON.stringify({ v: 1, tool: "meatfirewall", pr: w.store.pr.url, createdAt: 1, sessions: [], qa: [], files: { a: { hash: "x", comments } } })}\n\`\`\`\n`
    expect(parseContextComment(body([{ side: "up", line: 1, body: "x" }, { side: "new", line: -1, body: "x" }, { side: "new", line: 2, body: "ok" }]))!.files.a!.comments).toEqual([{ side: "new", line: 2, body: "ok" }])
    expect(parseContextComment(body("no"))!.files.a!.comments).toBeUndefined()
  })
})
