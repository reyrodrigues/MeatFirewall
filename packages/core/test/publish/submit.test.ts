import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { AppError, type WrittenContext } from "@meatfirewall/shared"
import { parseContextComment } from "../../src/publish/import.ts"
import { saveWritten, writtenKey } from "../../src/review/written.ts"
import { HEAD, World } from "./fakes.ts"
import { FAKE } from "../../../../fixtures/5A/secrets.ts"

const fails = async (p: Promise<unknown>, code: string) => {
  const err = await p.then(
    () => undefined,
    (e) => e,
  )
  expect(err).toBeInstanceOf(AppError)
  expect((err as AppError).code).toBe(code as AppError["code"])
  return err as AppError
}

const other = () => {
  const w = World.ready()
  w.github.login = "reviewer"
  return w
}

describe("plan", () => {
  test("approve, request changes, context and comment", async () => {
    const w = other()
    expect((await w.publish.plan(w.input)).event).toBe("APPROVE")
    w.verdict("src/a.ts", "changes", "rename it")
    const changes = await w.publish.plan(w.input)
    expect(changes).toMatchObject({ event: "REQUEST_CHANGES", ready: true, self: false, headSha: HEAD })
    expect(changes.body).toContain("- `src/a.ts`: rename it")
    w.github.login = "Author"
    expect(await w.publish.plan(w.input)).toMatchObject({
      event: "CONTEXT",
      self: true,
      changes: [{ path: "src/a.ts", note: "rename it" }],
    })
  })

  test("a verdict for an older diff is stale and never an approval", async () => {
    for (const hash of ["0123456789abcdef", "legacy-unknown"]) {
      const w = other()
      w.verdict("src/a.ts", "approved", undefined, hash)
      expect(await w.publish.plan(w.input)).toMatchObject({ ready: false, decided: 0, approved: [], stale: ["src/a.ts"] })
      await fails(w.publish.submitReview({ ...w.input, event: "APPROVE", body: "ok", expectedHeadSha: HEAD, planHash: "" }), "conflict")
      expect(w.github.writes).toEqual([])
    }
  })

  test("low-touch files need no verdict, while lockfiles do unless matched by lowTouchPatterns", async () => {
    const w = other()
    w.addFile("bun.lock")
    w.addFile("docs/x.md")
    w.store.settings.lowTouchPatterns = ["docs/"]
    expect(await w.publish.plan(w.input)).toMatchObject({ total: 2, decided: 1, ready: false })
    w.verdict("bun.lock", "approved")
    expect(await w.publish.plan(w.input)).toMatchObject({ total: 2, decided: 2, ready: true })
  })

  test("a file the model found nothing in needs no verdict, and the review says it was left out", async () => {
    const w = other()
    w.addFile("src/imports.ts")
    w.brief("src/imports.ts", { severity: 1, concerns: [] })
    w.store.pr.sessions = []
    const details = (await w.github.details()).data
    const context: WrittenContext = {
      summary: "s",
      goals: [],
      unannounced: [],
      unsupported: [],
      questions: [],
      files: {},
      order: [],
      skip: { "src/imports.ts": "Only import order" },
      commits: 1,
      model: "m",
      createdAt: 1,
    }
    saveWritten(w.deps.store, w.store.pr.id, writtenKey({ details, files: [], diffs: {} }), context)
    const plan = await w.publish.plan(w.input)
    expect(plan).toMatchObject({ total: 1, decided: 1, ready: true })
    expect(plan.summary).toContain("1 file left out, where the reviewer model found nothing to review")
    expect(plan.summary).not.toContain("glanced over")
    // A push makes the ranking out of date.
    w.github.head = "f".repeat(40)
    expect(await w.publish.plan(w.input)).toMatchObject({ total: 2, ready: false })
  })

  test("a change request on a low-touch file still counts", async () => {
    const w = other()
    w.addFile("bun.lock")
    w.verdict("bun.lock", "changes")
    expect((await w.publish.plan(w.input)).event).toBe("REQUEST_CHANGES")
  })

  test("stale cached data is refused, and so is a signed-out gh", async () => {
    const w = other()
    w.github.stale = true
    w.github.staleCause = new AppError("network", "down")
    await fails(w.publish.plan(w.input), "network")
    w.github.stale = false
    w.github.login = undefined
    await fails(w.publish.plan(w.input), "gh_unauthenticated")
  })

  test("the body carries no local paths, account name or secrets", async () => {
    const w = other()
    w.verdict("src/a.ts", "changes", `see /Users/zzauthor/work/app/src/a.ts and /home/bob/x, ask zzauthor, key ${FAKE.github}`)
    const { body } = await w.publish.plan(w.input)
    expect(body).toContain("see src/a.ts and ~/x")
    for (const leak of ["zzauthor", "/home/bob", FAKE.github]) expect(body).not.toContain(leak)
  })

  test("secrets in the body are listed, and kept only when the person says so", async () => {
    const w = other()
    w.verdict("src/a.ts", "changes", `key ${FAKE.github}`)
    const plan = await w.publish.plan(w.input)
    expect(plan.secrets).toHaveLength(1)
    expect(JSON.stringify(plan.secrets)).not.toContain(FAKE.github)
    const keepSecrets = plan.secrets.map((f) => f.id)
    const kept = await w.publish.plan({ ...w.input, keepSecrets })
    expect(kept.body).toContain(FAKE.github)
    const review = { ...w.input, event: "REQUEST_CHANGES" as const, body: kept.body, expectedHeadSha: HEAD, planHash: kept.planHash }
    await fails(w.publish.submitReview(review), "invalid_input")
    await w.publish.submitReview({ ...review, keepSecrets })
    expect(w.github.reviews).toHaveLength(1)
  })

  test("changed code without a diff and binaries both need a verdict", async () => {
    const w = other()
    w.github.fileList.push(
      { path: "huge.ts", status: "modified", additions: 9000, deletions: 1, sha: "1" },
      { path: "logo.png", status: "modified", additions: 0, deletions: 0, sha: "2" },
    )
    expect(await w.publish.plan(w.input)).toMatchObject({ ready: false, total: 3, unseen: ["huge.ts", "logo.png"] })
  })
})

describe("submitReview", () => {
  const input = (w: World, over: Parameters<World["planned"]>[0] = {}) => w.planned(over)

  test("a body loses local paths", async () => {
    const w = other()
    await w.publish.submitReview(await input(w, { body: "broke in /Users/zzauthor/work/app/src/a.ts" }))
    expect(w.github.reviews[0]!.body).toBe("broke in src/a.ts")
  })

  test("submits against the reviewed commit and records it", async () => {
    const w = other()
    await w.publish.submitReview(await input(w))
    expect(w.github.reviews).toEqual([{ event: "APPROVE", body: "Looks right", commitSha: HEAD }])
    expect(w.store.pr.submittedReview).toMatchObject({ event: "APPROVE", headSha: HEAD })
  })

  test("two clicks publish once, at the same time or one after the other", async () => {
    const w = other()
    const shown = await input(w)
    await Promise.all([w.publish.submitReview(shown), w.publish.submitReview(shown)])
    await fails(w.publish.submitReview(shown), "conflict")
    expect(w.github.reviews).toHaveLength(1)
  })

  test("head moved before reading, or right before writing", async () => {
    const w = other()
    const shown = await input(w)
    await fails(w.publish.submitReview({ ...shown, expectedHeadSha: "c".repeat(40) }), "head_moved")
    // Calls 1 and 2 belong to reading the PR; 3 is the check before the write.
    w.github.headCalls = 0
    w.github.onHead = (call) => {
      if (call === 3) w.github.head = "d".repeat(40)
    }
    await fails(w.publish.submitReview(shown), "head_moved")
    expect(w.github.writes).toEqual([])
  })

  test("a write that may have worked is not repeated", async () => {
    for (const error of [
      new AppError("timeout", "slow", { maybeApplied: true }),
      new AppError("github", "502", { status: 502 }),
      new Error("socket hang up"),
    ]) {
      const w = other()
      w.github.submitError = error
      await w.publish.submitReview(await input(w)).catch(() => {})
      w.github.submitError = undefined
      await fails(w.publish.submitReview(await input(w)), "conflict")
      expect(w.github.writes).toEqual(["review"])
      // Saying something else is a deliberate new review.
      await w.publish.submitReview(await input(w, { body: "Checked GitHub, posting again" }))
      expect(w.github.reviews).toHaveLength(1)
    }
  })

  test("a rejected write can be tried again", async () => {
    const w = other()
    w.github.submitError = new AppError("github", "Unprocessable", { status: 422 })
    await fails(w.publish.submitReview(await input(w)), "github")
    w.github.submitError = undefined
    await w.publish.submitReview(await input(w))
    expect(w.github.reviews).toHaveLength(1)
  })

  test("refuses approval of your own PR, approval over change requests, and secrets", async () => {
    const own = World.ready()
    await fails(own.publish.submitReview(await input(own, { event: "APPROVE" })), "invalid_input")
    const w = other()
    await fails(w.publish.submitReview({ ...(await input(w)), body: `token ${FAKE.anthropic}` }), "invalid_input")
    w.verdict("src/a.ts", "changes")
    await fails(w.publish.submitReview(await input(w, { event: "APPROVE" })), "conflict")
    expect([...own.github.writes, ...w.github.writes]).toEqual([])
  })
})

describe("context", () => {
  // What the last preview showed: the one a dialog holds on to.
  const shown = new WeakMap<World, string>()
  const preview = async (w: World): Promise<void> => void shown.set(w, (await w.publish.contextPreview(w.input)).previewHash)
  const publish = (w: World) => w.publish.publishContext({ ...w.input, expectedHeadSha: HEAD, previewHash: shown.get(w) ?? "" })

  test("publishes exactly the preview, records it, and resolves it", async () => {
    const w = World.ready()
    const { preview, result } = await w.previewAndPublish({ note: "Ready" })
    expect(w.github.commentList[0]!.body).toBe(preview.body)
    expect(preview).toMatchObject({ chars: preview.body.length, dropped: [], updatesExisting: false })
    expect(preview.counts).toMatchObject({ sessions: 1, prompts: 1, briefs: 1, verdicts: 1 })
    expect(result).toMatchObject({ updated: false, resolved: true })
    expect(w.github.writes).toEqual(["create", "minimize"])
    expect(w.store.pr.contextComment).toMatchObject({ resolved: true })
    expect(w.store.pr.submittedReview).toMatchObject({ event: "CONTEXT", headSha: HEAD })
  })

  test("a flagged file goes with the context, for people and for their app", async () => {
    const w = World.ready()
    w.verdict("src/a.ts", "changes", "Not sure about *this*")
    const { preview, result } = await w.previewAndPublish({ note: "Ready" })
    expect(result.resolved).toBe(true)
    expect(preview.body).toContain("**Flagged by the author:**\n\n- `src/a.ts`: Not sure about \\*this\\*")
    expect(parseContextComment(preview.body)?.files["src/a.ts"]).toMatchObject({ verdict: "changes", note: "Not sure about *this*" })
    expect(w.github.writes).toEqual(["create", "minimize"])
  })

  test("two clicks publish one comment", async () => {
    const w = World.ready()
    await preview(w)
    await Promise.all([publish(w), publish(w)])
    w.now += 5000
    await publish(w)
    expect(w.github.writes.filter((x) => x === "create" || x === "update")).toEqual(["create"])
  })

  test("updates the author's own comment, never someone else's or one that only quotes the marker", async () => {
    const w = World.ready()
    const stranger = w.github.addComment("stranger", "<!-- meatfirewall:context v1 -->\nold")
    const quote = w.github.addComment("author", "What is <!-- meatfirewall:context v1 -->?")
    const mine = w.github.addComment("author", "<!-- meatfirewall:context v1 -->\nold")
    const { preview, result } = await w.previewAndPublish()
    expect(preview.updatesExisting).toBe(true)
    expect(result.updated).toBe(true)
    expect(w.github.commentList.find((c) => c.id === mine.id)!.body).toBe(preview.body)
    for (const c of [stranger, quote]) expect(w.github.commentList.find((x) => x.id === c.id)!.body).toBe(c.body)
  })

  test("a failed minimize is reported, and retrying only minimizes", async () => {
    const w = World.ready()
    w.github.minimizeError = new AppError("github", "nope")
    const first = await w.previewAndPublish()
    expect(first.result.resolved).toBe(false)
    shown.set(w, first.preview.previewHash)
    w.github.minimizeError = undefined
    expect((await publish(w)).resolved).toBe(true)
    expect(w.github.writes).toEqual(["create", "minimize", "minimize"])
  })

  test("a create that may have worked is updated on retry, never duplicated", async () => {
    const w = World.ready()
    const create = w.github.createComment.bind(w.github)
    w.github.createComment = async (pr, body) => {
      await create(pr, body)
      throw new AppError("timeout", "slow", { maybeApplied: true })
    }
    await preview(w)
    await fails(publish(w), "timeout")
    await publish(w)
    expect(w.github.commentList).toHaveLength(1)
    expect(w.github.writes).toEqual(["create", "minimize"])
  })

  test("stops without a preview, or when the content changed since", async () => {
    const w = World.ready()
    await fails(publish(w), "conflict")
    await preview(w)
    w.asks.push("one more thing")
    await fails(publish(w), "conflict")
    expect(w.github.writes).toEqual([])
  })

  test("stops on a secret the preview did not show", async () => {
    const w = World.ready()
    await preview(w)
    w.asks.push(`use ${FAKE.aws}`)
    expect((await fails(publish(w), "conflict")).message).toContain("differs from the preview")
    expect(w.github.writes).toEqual([])
  })

  test("only the author, only when fully and currently approved, only at the expected head", async () => {
    await fails(other().publish.contextPreview({ prId: "acme-app-7" }), "invalid_input")
    const w = World.ready()
    await preview(w)
    await fails(w.publish.publishContext({ ...w.input, expectedHeadSha: "c".repeat(40), previewHash: shown.get(w)! }), "head_moved")
    w.verdict("src/a.ts", "approved", undefined, "legacy-unknown")
    await preview(w)
    await fails(publish(w), "conflict")
    expect(w.github.writes).toEqual([])
  })
})
