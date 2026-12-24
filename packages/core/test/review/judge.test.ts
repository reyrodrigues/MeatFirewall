import { expect, test } from "bun:test"
import { AppError, type HostThread } from "@meatfirewall/shared"
import { createCommentHandlers } from "../../src/server/comments.ts"
import { harness, promptOf, say } from "./fakes.ts"

const said = (id: string, body: string, more: Partial<HostThread> = {}): HostThread => ({
  id,
  path: null,
  side: "new",
  line: null,
  resolved: false,
  outdated: false,
  comments: [{ author: "ann", body, url: "", at: "" }],
  ...more,
})

function setup(threads: HostThread[]) {
  const h = harness()
  const state = { threads }
  Object.assign(h.deps.github, { threads: async () => ({ data: state.threads, stale: false }) })
  const handlers = createCommentHandlers({
    store: h.deps.store as never,
    clock: h.deps.clock,
    events: h.deps.events,
    github: h.deps.github,
    reviews: h.service,
  })
  const list = async () => {
    const r = await handlers["comments.imported"]({ prId: h.prId })
    return { why: Object.fromEntries(r.threads.map((t) => [t.id, t.irrelevant])), unjudged: r.unjudged }
  }
  return { h, state, list, judge: () => handlers["comments.judge"]({ prId: h.prId }) }
}

test("irrelevant comments are marked one by one, once, until someone replies", async () => {
  const { h, state, list, judge } = setup([
    said("a", "Preview: https://x.example"),
    said("b", "This loses the lock."),
    said("c", "Old", { resolved: true }),
  ])
  h.llm.script = () =>
    say(JSON.stringify({ irrelevant: [{ id: 1, reason: "Link to a preview" }, { id: 9, reason: "nobody" }, { id: "x" }] }))
  expect(await list()).toEqual({ why: { a: undefined, b: undefined, c: undefined }, unjudged: true })
  await Promise.all([judge(), judge()])
  expect(h.calls.length).toBe(1)
  expect(promptOf(h.calls[0]!)).toContain("This loses the lock.")
  expect(promptOf(h.calls[0]!)).not.toContain("Old")
  expect(await list()).toEqual({ why: { a: "Link to a preview", b: undefined, c: undefined }, unjudged: false })
  expect(h.of("comments.changed").length).toBe(1)
  await judge()
  expect(h.calls.length).toBe(1)

  // With a reply it is another conversation: in view until it is judged again.
  state.threads = state.threads.map((t) =>
    t.id === "a" ? { ...t, comments: [...t.comments, { author: "bo", body: "It is broken", url: "", at: "" }] } : t,
  )
  expect(await list()).toEqual({ why: { a: undefined, b: undefined, c: undefined }, unjudged: true })
  h.llm.script = () => say('{"irrelevant": []}')
  await judge()
  expect(promptOf(h.calls[1]!)).toContain("It is broken")
  expect(promptOf(h.calls[1]!)).not.toContain("This loses the lock.")
  expect(await list()).toMatchObject({ why: { a: undefined }, unjudged: false })
})

test("when the model fails every comment stays in view", async () => {
  const { h, list, judge } = setup([said("a", "Preview")])

  h.llm.script = async function* () {
    throw new AppError("llm_auth", "Bad key")
  }
  await expect(judge()).rejects.toMatchObject({ code: "llm_auth" })
  expect(await list()).toEqual({ why: { a: undefined }, unjudged: true })
})
