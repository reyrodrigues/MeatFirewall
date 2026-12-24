/** Review findings 25 to 27: publish only what was on screen, resolve without posting, no silent skips. */
import "../publish/setup.ts"
import { describe, expect, test } from "bun:test"
import { AppError, methods } from "@meatfirewall/shared"
import { HEAD, World } from "../publish/fakes.ts"
import { diffOf, setup } from "../server/fakes.ts"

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
const planned = async (w: World, summary = "Looks right", keepSecrets?: string[]) => {
  const p = await w.publish.plan({ ...w.input, summary, keepSecrets })
  const event = p.event === "CONTEXT" ? ("COMMENT" as const) : p.event
  return { ...w.input, event, body: p.body, expectedHeadSha: p.headSha, planHash: p.planHash, keepSecrets }
}

describe("25: only what was on screen is published", () => {
  test("the contract requires the hashes", () => {
    const review = { prId: "p", event: "APPROVE", body: "", expectedHeadSha: "h" }
    expect(methods["submit.review"].input.safeParse(review).success).toBe(false)
    expect(methods["submit.context"].input.safeParse({ prId: "p", expectedHeadSha: "h" }).success).toBe(false)
  })

  test("a review whose inputs changed since the plan is refused before any write", async () => {
    const changes: ((w: World) => void)[] = [
      (w) => w.verdict("src/a.ts", "changes", "rename it"),
      (w) => w.addFile("bun.lock"),
      (w) => {
        w.github.fileList.push({ path: "huge.ts", status: "modified", additions: 0, deletions: 0 })
        w.verdict("huge.ts", "approved")
      },
    ]
    for (const change of changes) {
      const w = other()
      const shown = await planned(w)
      change(w)
      await fails(w.publish.submitReview(shown), "conflict")
      expect(w.github.writes).toEqual([])
    }
  })

  test("another body, event or choice of kept secrets is not what was shown", async () => {
    for (const patch of [{ body: "something else" }, { event: "COMMENT" as const }, { keepSecrets: ["secret-1"] }]) {
      const w = other()
      await fails(w.publish.submitReview({ ...(await planned(w)), ...patch }), "conflict")
      expect(w.github.writes).toEqual([])
    }
    const w = other()
    await w.publish.submitReview(await planned(w))
    expect(w.github.reviews).toHaveLength(1)
  })

  test("a silent second preview does not let the first one publish something else", async () => {
    const w = World.ready()
    const shown = await w.publish.contextPreview(w.input)
    w.asks.push("one more thing")
    const unseen = await w.publish.contextPreview(w.input)
    const send = (previewHash: string) => w.publish.publishContext({ ...w.input, expectedHeadSha: HEAD, previewHash })
    await fails(send(shown.previewHash), "conflict")
    await fails(send("nonsense"), "conflict")
    expect(w.github.writes).toEqual([])
    await send(unseen.previewHash)
    expect(w.github.commentList[0]!.body).toBe(unseen.body)
  })
})

describe("26: resolving the context comment", () => {
  test("minimises the posted comment and writes nothing else", async () => {
    const w = World.ready()
    await fails(w.publish.resolveContext(w.input), "not_found")
    w.github.addComment("stranger", "<!-- meatfirewall:context v1 -->\nnot mine")
    await fails(w.publish.resolveContext(w.input), "not_found")
    const mine = w.github.addComment("author", "<!-- meatfirewall:context v1 -->\nmine")
    w.asks.push("changed since it was posted")
    expect(await w.publish.resolveContext(w.input)).toEqual({ url: mine.url, resolved: true })
    expect(w.github.writes).toEqual(["minimize"])
    expect(w.store.pr.contextComment).toMatchObject({ id: mine.id, resolved: true })
    expect(w.store.pr.submittedReview).toBeUndefined()
    w.github.minimizeError = new AppError("github", "nope")
    expect(await w.publish.resolveContext(w.input)).toEqual({ url: mine.url, resolved: false })
  })
})

describe("27: what counts as a duplicate review", () => {
  test("approve, request changes, approve sends all three, and a repeat says so", async () => {
    const w = other()
    await w.publish.submitReview(await planned(w))
    w.verdict("src/a.ts", "changes", "wait")
    await w.publish.submitReview(await planned(w))
    w.verdict("src/a.ts", "approved")
    await w.publish.submitReview(await planned(w))
    expect(w.github.reviews.map((r) => r.event)).toEqual(["APPROVE", "REQUEST_CHANGES", "APPROVE"])
    expect((await fails(w.publish.submitReview(await planned(w)), "conflict")).message).toContain("already")
    expect(w.github.reviews).toHaveLength(3)
  })
})

describe("FileRow.reviewed", () => {
  test("lapses when the diff changes", async () => {
    const t = setup()
    t.addPR()
    const reviewed = async () => (await t.call("prs.get", { prId: "o-r-1" })).files[0].reviewed
    await reviewed()
    await t.call("files.setReviewed", { prId: "o-r-1", path: "a.ts", reviewed: true })
    expect(await reviewed()).toBe(true)
    t.github.diff["a.ts"] = diffOf("a.ts", "+NEW")
    expect(await reviewed()).toBe(false)
    await t.call("files.setReviewed", { prId: "o-r-1", path: "a.ts", reviewed: true })
    expect(await reviewed()).toBe(true)
  })
})
