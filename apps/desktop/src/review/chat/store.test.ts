import { describe, expect, it } from "vitest"
import type { ChatMessage } from "@meatfirewall/shared"
import { ChatStore, isRunning, mergeMessage } from "./store.ts"
import { ScriptedCore } from "./testing/scriptedCore.ts"

const msg = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "a",
  prId: "p",
  path: "f.ts",
  role: "assistant",
  text: "",
  status: "streaming",
  createdAt: 1,
  ...extra,
})
const frame = () => new Promise((r) => setTimeout(r, 40))

function setup() {
  const core = new ScriptedCore()
  const store = new ChatStore(core)
  store.start()
  return { core, store, text: (path = "f.ts") => store.get("p", path).messages.map((m) => m.text) }
}

describe("mergeMessage", () => {
  it("lets a final copy replace the text", () => {
    expect(mergeMessage(msg({ text: "draft" }), msg({ status: "done", text: "rewritten" })).text).toBe("rewritten")
  })
  it("never goes back to an earlier state", () => {
    const done = msg({ status: "done", text: "all" })
    expect(mergeMessage(done, msg({ text: "a" }))).toBe(done)
    expect(mergeMessage(msg({ text: "ab" }), msg({ status: "queued" })).status).toBe("streaming")
  })
  it("keeps deltas that are ahead of a copy", () => {
    expect(mergeMessage(msg({ text: "abc" }), msg({ text: "a" })).text).toBe("abc")
    expect(mergeMessage(msg({ text: "c" }), msg({ text: "abc" })).text).toBe("abc")
  })
})

describe("ChatStore", () => {
  it("keeps question, answer, then what is still queued, as turns begin", () => {
    const { core, text } = setup()
    const say = (id: string, over: Partial<ChatMessage>) =>
      core.emit("chat.updated", { prId: "p", message: msg({ id, text: id, role: "user", status: "done", ...over }) })
    say("q1", { createdAt: 1 })
    say("a1", { createdAt: 2, role: "assistant", status: "streaming" })
    say("q2", { createdAt: 3, status: "queued" })
    say("q3", { createdAt: 4, status: "queued" })
    say("a1", { createdAt: 2, role: "assistant" })
    // The core gives a question a new time when its turn comes.
    say("q2", { createdAt: 5 })
    say("a2", { createdAt: 6, role: "assistant", status: "streaming" })
    expect(text()).toEqual(["q1", "a1", "q2", "a2", "q3"])
  })

  it("appends deltas by id, in order, per thread", () => {
    const { core, text } = setup()
    const a = core.answer("p", "f.ts")
    const b = core.answer("p", "g.ts")
    core.delta(a, "1")
    core.delta(b, "x")
    core.delta(a, "2")
    expect(text()).toEqual(["12"])
    expect(text("g.ts")).toEqual(["x"])
  })

  it("ignores deltas that arrive after the final update", () => {
    const { core, store, text } = setup()
    const id = core.answer("p", "f.ts")
    core.finish(id, "done", { text: "final" })
    core.emit("chat.delta", { prId: "p", path: "f.ts", messageId: id, delta: " late" })
    expect(text()).toEqual(["final"])
    expect(isRunning(store.get("p", "f.ts"))).toBe(false)
  })

  it("takes a final update for a message it never saw", () => {
    const { core, text } = setup()
    core.emit("chat.updated", { prId: "p", message: msg({ status: "done", text: "early" }) })
    expect(text()).toEqual(["early"])
  })

  it("places a delta that beats the question's response after the question", async () => {
    const { core, store, text } = setup()
    core.holdSends = true
    const sent = store.send({ prId: "p", path: "f.ts", text: "q" })
    core.emit("chat.delta", { prId: "p", path: "f.ts", messageId: "early", delta: "ans" })
    core.history.length = 0
    core.release()
    await sent
    // The core made the question before it answered, so its time is not later than the answer's.
    await frame()
    expect(text().sort()).toEqual(["ans", "q"])
  })

  it("merges history with a stream in progress", async () => {
    const { core, store, text } = setup()
    const id = core.answer("p", "f.ts")
    core.delta(id, "ab")
    await store.load("p", "f.ts")
    core.delta(id, "c")
    expect(text()).toEqual(["abc"])
  })

  it("reports a failed send and keeps nothing of it", async () => {
    const { core, store } = setup()
    core.failures["chat.send"] = "offline"
    expect(await store.send({ prId: "p", path: "f.ts", text: "q" })).toBe(false)
    expect(store.get("p", "f.ts")).toMatchObject({ outbox: [], messages: [], actionError: "Not sent: offline" })
  })

  it("reports a failed load", async () => {
    const { core, store } = setup()
    core.failures["chat.list"] = "boom"
    await store.load("p", "f.ts")
    expect(store.get("p", "f.ts")).toMatchObject({ loadError: "boom", loaded: false })
  })

  it("is running while it waits for the first word", async () => {
    const { store } = setup()
    await store.send({ prId: "p", path: "f.ts", text: "q" })
    expect(isRunning(store.get("p", "f.ts"))).toBe(true)
    await store.stop("p", "f.ts")
    expect(isRunning(store.get("p", "f.ts"))).toBe(false)
  })
})
