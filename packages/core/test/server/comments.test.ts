import { expect, test } from "bun:test"
import { createCommentHandlers } from "../../src/server/comments.ts"
import { FakeStore } from "./fakes.ts"

test("comments.*: save, reword, delete, and nothing about a posted one", async () => {
  const store = new FakeStore()
  store.prs.set("p", { id: "p" } as never)
  const events: string[] = []
  const h = createCommentHandlers({ store: store as never, clock: { now: () => 5 }, events: { emit: (e: string) => void events.push(e) } as never })
  const line = { prId: "p", path: "a.ts", side: "new" as const, line: 2, quote: "x" }
  const { comment } = await h["comments.save"]({ ...line, body: "  why?\n" })
  expect(comment).toMatchObject({ body: "why?", line: 2 })
  await h["comments.save"]({ ...line, line: 9, id: comment.id, body: "how?" })
  expect((await h["comments.list"]({ prId: "p" })).comments).toMatchObject([{ id: comment.id, line: 2, body: "how?" }])
  const code = async (f: () => unknown) => { try { await f() } catch (e) { return (e as { code: string }).code } }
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
