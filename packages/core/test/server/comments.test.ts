import { expect, test } from "bun:test"
import { createCommentHandlers } from "../../src/server/comments.ts"
import { FakeGitHub, FakeStore } from "./fakes.ts"

test("comments.*: save, reword, delete, and nothing about a posted one", async () => {
  const store = new FakeStore()
  store.prs.set("p", { id: "p" } as never)
  const events: string[] = []
  const h = createCommentHandlers({
    store: store as never,
    clock: { now: () => 5 },
    events: { emit: (e: string) => void events.push(e) } as never,
    github: new FakeGitHub(),
    reviews: {} as never,
  })
  const line = { prId: "p", path: "a.ts", side: "new" as const, line: 2, quote: "x" }
  const { comment } = await h["comments.save"]({ ...line, body: "  why?\n" })
  expect(comment).toMatchObject({ body: "why?", line: 2 })
  await h["comments.save"]({ ...line, line: 9, id: comment.id, body: "how?" })
  expect((await h["comments.list"]({ prId: "p" })).comments).toMatchObject([{ id: comment.id, line: 2, body: "how?" }])
  const code = async (f: () => unknown) => {
    try {
      await f()
    } catch (e) {
      return (e as { code: string }).code
    }
  }
  expect(await code(() => h["comments.save"]({ ...line, body: "  " }))).toBe("invalid_input")
  expect(await code(() => h["comments.save"]({ ...line, prId: "other", body: "x" }))).toBe("not_found")
  expect(await code(() => h["comments.save"]({ ...line, id: "nope", body: "x" }))).toBe("not_found")
  store.putLineComment({ ...comment, sentAt: 9 })
  expect(await code(() => h["comments.save"]({ ...line, id: comment.id, body: "x" }))).toBe("conflict")
  expect(await code(() => h["comments.delete"]({ prId: "p", id: comment.id }))).toBe("conflict")
  store.putLineComment(comment)
  await h["comments.delete"]({ prId: "p", id: comment.id })
  expect(store.lineComments).toEqual([])
  expect(events).toEqual(["comments.changed", "comments.changed", "comments.changed"])
})

test("comments.imported leaves out MeatFirewall's own context and empty ones", async () => {
  const store = new FakeStore()
  store.prs.set("p", { id: "p" } as never)
  const github = new FakeGitHub()
  const said = (id: string, ...bodies: string[]) => ({
    id,
    path: null,
    side: "new" as const,
    line: null,
    resolved: false,
    outdated: false,
    comments: bodies.map((body) => ({ author: "ann", body, url: "", at: "" })),
  })
  github.threadList = [said("a", "Nice"), said("b", "<!-- meatfirewall:context v1 -->\nlong"), said("c", " "), said("d", "One", "", "Two")]
  const h = createCommentHandlers({
    store: store as never,
    clock: { now: () => 5 },
    events: { emit: () => {} } as never,
    github,
    reviews: {} as never,
  })
  const { threads, stale } = await h["comments.imported"]({ prId: "p" })
  expect(stale).toBe(false)
  expect(threads.map((t) => [t.id, t.comments.length])).toEqual([
    ["a", 1],
    ["d", 2],
  ])
  expect(await (async () => h["comments.imported"]({ prId: "gone" }))().catch((e) => e.code)).toBe("not_found")
})
