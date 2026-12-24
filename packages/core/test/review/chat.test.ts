import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AppError, type LlmClient, type LlmEvent, type LlmRequest } from "@meatfirewall/shared"
import { fitMessages } from "../../src/review/chat.ts"
import { MAX_TOOL_CALLS } from "../../src/review/prompts.ts"
import { createReviewRuntime } from "../../src/review/index.ts"
import type { ServerDeps } from "../../src/server/deps.ts"
import type { ReviewService } from "../../src/server/services.ts"
import { createLimiter } from "../../src/llm/limiter.ts"
import { openStore } from "../../src/store/index.ts"
import { callTool, contextOf, failWith, gate, harness, prFile, promptOf, reply, say, until } from "./fakes.ts"

const send = (h: ReturnType<typeof harness>, text: string, p = "a.ts") => h.service.send({ prId: h.prId, path: p, text })
const list = async (h: ReturnType<typeof harness>, p = "a.ts") => (await h.service.listMessages({ prId: h.prId, path: p })).messages
const brief = (m: { role: string; text: string; status: string }[]) => m.map((x) => [x.role, x.text, x.status])
const model = (contextWindow: number, tools: boolean | null = true) => [
  { connectionId: "c", id: "m", name: "m", contextWindow, maxOutput: null, efforts: [], defaultEffort: null, tools },
]

/** Yields `first`, then waits; ignores its abort signal. */
const held = (first: string, hold: Promise<void>) =>
  async function* (): AsyncGenerator<LlmEvent> {
    yield { type: "text", delta: first }
    await hold
    yield* say(" rest")
  }
const never = new Promise<void>(() => {})

describe("chat", () => {
  test("streams an answer, keeps history and sends stable context first", async () => {
    const h = harness({ script: () => say("Because.") })
    const sent = await send(h, "Why?")
    expect(sent.message).toMatchObject({ role: "user", text: "Why?" })
    await h.runtime.idle()
    await send(h, "And?")
    await h.runtime.idle()
    expect(brief(await list(h))).toEqual([
      ["user", "Why?", "done"],
      ["assistant", "Because.", "done"],
      ["user", "And?", "done"],
      ["assistant", "Because.", "done"],
    ])
    expect(h.of("chat.delta")[0]).toMatchObject({ prId: h.prId, path: "a.ts", delta: "Because." })
    const [first, second] = h.calls as [LlmRequest, LlmRequest]
    expect(second.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"])
    expect(second.system).toEqual(first.system)
    expect(second.messages[0]!.content.slice(0, 1)).toEqual(first.messages[0]!.content.slice(0, 1))
    expect(first.messages[0]!.content[0]).toMatchObject({ cache: true })
    expect(contextOf(first, 0)).toContain("please change the value")
    expect(contextOf(first, 1)).toContain("+new")
    expect(first.tools?.map((t) => t.name)).toEqual(["read_file", "grep", "glob"])
  })

  test("streams the reasoning beside the answer, keeps it, and never sends it back", async () => {
    const h = harness()
    h.llm.script = async function* () {
      yield { type: "reasoning" as const }
      yield { type: "reasoning" as const, delta: "SECRET " }
      yield { type: "reasoning" as const, delta: "thought" }
      yield* say("Because.")
    }
    await send(h, "Why?")
    await h.runtime.idle()
    expect(h.calls[0]!.showReasoning).toBe(true)
    expect(
      h
        .of("chat.reasoning")
        .map((e) => (e as { delta: string }).delta)
        .join(""),
    ).toBe("SECRET thought")
    expect((await list(h))[1]).toMatchObject({ text: "Because.", reasoning: "SECRET thought", status: "done" })
    await send(h, "And?")
    await h.runtime.idle()
    expect(JSON.stringify(h.calls[1])).not.toContain("SECRET")
  })

  test("says how many file reads are left when few are", async () => {
    let n = 0
    const h = harness({ script: () => (n++ < MAX_TOOL_CALLS - 3 ? callTool(`t${n}`, "read_file", { path: "a.ts" }) : say("done")) })
    h.gh.at["a.ts"] = "const x = 1"
    await send(h, "q")
    await h.runtime.idle()
    expect(JSON.stringify(h.calls[1]!.messages.at(-1))).not.toContain("more file reads")
    expect(JSON.stringify(h.calls.at(-1)!.messages.at(-1))).toContain("[3 more file reads or searches for this answer]")
  })

  test("a coding agent only writes briefs: a question to it is refused, and not kept", async () => {
    const client = { connection: { id: "c", name: "Claude Code", kind: "cli" } } as unknown as LlmClient
    const h = harness({ deps: { llm: { client: () => client, limit: (_id, fn) => fn(), setSecret: () => {} } } })
    await expect(send(h, "Why?")).rejects.toMatchObject({ code: "invalid_input" })
    expect(await list(h)).toEqual([])
  })

  test("a separate chat model answers for a coding agent, and does not write the briefs after that", async () => {
    const asked: string[] = []
    const client = (id: string) =>
      ({
        connection: { id, name: id, kind: id === "agent" ? "cli" : "openai-compatible" },
        async *stream(req: LlmRequest) {
          asked.push(`${id}/${req.modelId}`)
          yield* say("Because.")
        },
      }) as unknown as LlmClient
    const h = harness({ deps: { llm: { client, limit: (_id, fn) => fn(), setSecret: () => {} } } })
    const reviewer = { connectionId: "agent", modelId: "opus" }
    const chatModel = { connectionId: "host", modelId: "chatty" }
    h.store.settings = { ...h.store.settings, reviewerModel: reviewer, chatModel }
    h.store.updatePR(h.prId, (p) => ({ ...p, reviewModel: reviewer }))
    await send(h, "Why?")
    await h.runtime.idle()
    await h.service.send({ prId: h.prId, path: "a.ts", text: "And?", model: chatModel })
    await h.runtime.idle()
    expect(asked).toEqual(["host/chatty", "host/chatty"])
    expect(h.store.getPR(h.prId)?.reviewModel).toEqual(reviewer)
  })

  test("messages sent while busy are queued and answered in order", async () => {
    const hold = gate()
    const h = harness()
    h.llm.script = held("one", hold.wait)
    await send(h, "q1")
    await until(() => h.of("chat.delta").length === 1)
    const second = await send(h, "q2")
    await send(h, "q3")
    expect(second.message.status).toBe("queued")
    h.llm.script = () => say("later")
    hold.open()
    await h.runtime.idle()
    expect((await list(h)).map((m) => `${m.text}:${m.status}`)).toEqual([
      "q1:done",
      "one rest:done",
      "q2:done",
      "later:done",
      "q3:done",
      "later:done",
    ])
  })

  test("stop on one file leaves another file's answer alone and withdraws only its own queue", async () => {
    const hold = gate()
    const h = harness({ files: [prFile("a.ts"), prFile("b.ts")] })
    h.llm.script = held("one", hold.wait)
    await send(h, "a1")
    await until(() => h.of("chat.delta").length === 1)
    expect((await list(h))[1]).toMatchObject({ text: "one", status: "streaming" })
    await send(h, "b1", "b.ts")
    await send(h, "a2")
    await h.service.stop({ prId: h.prId, path: "b.ts" })
    h.llm.script = () => say("later")
    hold.open()
    await h.runtime.idle()
    expect(brief(await list(h, "b.ts"))).toEqual([["user", "b1", "stopped"]])
    expect((await list(h)).map((m) => `${m.text}:${m.status}`)).toEqual(["a1:done", "one rest:done", "a2:done", "later:done"])
  })

  test("another file has its own conversation and sees a digest of the questions", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("b.ts")], script: () => say("ok") })
    await send(h, "Is this cached?")
    await h.runtime.idle()
    await send(h, "And here?", "b.ts")
    await h.runtime.idle()
    expect(h.calls[1]!.messages).toHaveLength(1)
    expect(contextOf(h.calls[1]!, 1)).toContain("[a.ts] Is this cached?")
  })

  test("stop ends only the running answer, keeps its text, and the queue still runs", async () => {
    const h = harness()
    h.llm.script = held("partial", never)
    await send(h, "q1")
    await until(() => h.of("chat.delta").length === 1)
    await send(h, "q2")
    h.llm.script = () => say("second")
    await h.service.stop({ prId: h.prId })
    await until(() => h.of("chat.delta").length === 2)
    expect(brief(await list(h))).toEqual([
      ["user", "q1", "done"],
      ["assistant", "partial", "stopped"],
      ["user", "q2", "done"],
      ["assistant", "second", "done"],
    ])
  })

  test("a reply that arrives after stop changes nothing", async () => {
    const hold = gate()
    const h = harness()
    h.llm.script = held("partial", hold.wait)
    await send(h, "q1")
    await until(() => h.of("chat.delta").length === 1)
    await h.service.stop({ prId: h.prId })
    hold.open()
    await h.runtime.idle()
    expect((await list(h))[1]).toMatchObject({ text: "partial", status: "stopped" })
    await h.service.stop({ prId: h.prId }) // nothing running
  })

  test("failures end in error and do not block the next message", async () => {
    const h = harness({ script: () => failWith(new AppError("llm_auth", "Bad key")) })
    await send(h, "q1")
    await h.runtime.idle()
    expect((await list(h))[1]).toMatchObject({ status: "error", error: "Bad key" })
    h.llm.script = async function* () {
      yield { type: "text", delta: "half" } // ends without "done"
    }
    await send(h, "q2")
    await h.runtime.idle()
    expect((await list(h))[3]).toMatchObject({ status: "error", text: "half" })
    h.llm.script = () => say("", "refusal")
    await send(h, "q3")
    await h.runtime.idle()
    expect((await list(h))[5]!.error).toContain("declined")
  })

  test("a silent stream times out", async () => {
    const h = harness({ deps: { idleTimeoutMs: 10 } })
    h.llm.script = held("x", never)
    await send(h, "q")
    await h.runtime.idle()
    expect((await list(h))[1]).toMatchObject({ status: "error", text: "x" })
  })

  test("a question asked before the checkout is found still gets code search", async () => {
    const found = gate()
    const h: ReturnType<typeof harness> = harness({
      script: () => say("ok"),
      deps: {
        discovery: async () => {
          await found.wait
          h.store.updatePR("o-r-1", (p) => ({ ...p, directory: "/repo" }))
        },
      },
    })
    await send(h, "q")
    await Bun.sleep(5)
    expect(h.calls).toHaveLength(0)
    found.open()
    await h.runtime.idle()
    expect((await list(h))[1]).toMatchObject({ status: "done", text: "ok" })
    expect(h.store.prs.get("o-r-1")!.directory).toBe("/repo")
  })

  test("a rate limit is retried", async () => {
    let n = 0
    const h = harness({ script: () => (n++ === 0 ? failWith(new AppError("llm_rate_limit", "slow")) : say("ok")) })
    await send(h, "q")
    await h.runtime.idle()
    expect((await list(h))[1]).toMatchObject({ status: "done", text: "ok" })
    expect(h.sleeps).toHaveLength(1)
  })

  test("close gives every open message a final status", async () => {
    const h = harness()
    h.llm.script = held("x", never)
    await send(h, "q1")
    await send(h, "q2")
    h.runtime.close()
    expect((await list(h)).map((m) => m.status).sort()).toEqual(["done", "stopped", "stopped"])
  })

  test("forget aborts and writes nothing more", async () => {
    const h = harness()
    h.llm.script = held("x", never)
    await send(h, "q1")
    await send(h, "q2")
    const before = JSON.stringify([...h.store.messages])
    const events = h.events.length
    await h.service.forget(h.prId)
    await new Promise((r) => setTimeout(r, 5))
    expect(JSON.stringify([...h.store.messages])).toBe(before)
    expect(h.events.length).toBe(events)
  })

  test("stop gives up a place still queued at the connection's limit", async () => {
    const limiter = createLimiter(() => 1)
    const h = harness()
    const llm = { ...h.deps.llm, limit: <T>(id: string, fn: () => Promise<T>, signal?: AbortSignal) => limiter.run(id, fn, signal) }
    const runtime = createReviewRuntime({ ...h.deps, llm })
    const hold = gate()
    const busy = limiter.run("c", () => hold.wait)
    await runtime.service.send({ prId: h.prId, path: "a.ts", text: "q" })
    await new Promise((r) => setTimeout(r, 5))
    await runtime.service.stop({ prId: h.prId })
    await runtime.idle()
    hold.open()
    await busy
    expect(h.calls).toHaveLength(0)
    expect((await list(h))[1]).toMatchObject({ status: "stopped" })
  })

  test("tools run in a loop with a limit on calls", async () => {
    let n = 0
    const h = harness({
      script: (req) => {
        const last = req.messages.at(-1)!.content[0]!
        if (last.type === "tool_result" && last.content.includes("limit for this answer")) return say("done anyway")
        return callTool(`t${n++}`, "read_file", { path: "a.ts" })
      },
    })
    h.gh.at["a.ts"] = "const x = 1"
    await send(h, "q")
    await h.runtime.idle()
    expect((await list(h))[1]).toMatchObject({ status: "done", text: "done anyway" })
    expect(h.calls).toHaveLength(MAX_TOOL_CALLS + 2)
    expect(promptOf(h.calls[1]!)).toContain("const x = 1")
  })

  test("asked to move, the model moves the review and the answer ends there", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("src/b.ts")] })
    h.llm.script = () => callTool("t", "move_review", { action: "open_file", path: "b.ts", then_ask: "Why?" })
    await h.service.send({ prId: h.prId, path: "a.ts", text: "open b and tell me why", mayMove: true })
    await h.runtime.idle()
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]!.tools?.map((t) => t.name)).toContain("move_review")
    expect(h.of("review.move")).toEqual([
      { prId: h.prId, path: "a.ts", chunkIndex: undefined, move: { action: "open_file", path: "src/b.ts", thenAsk: "Why?" } },
    ])
    expect(brief(await list(h)).at(-1)).toEqual(["assistant", "\u2192 Open src/b.ts", "done"])

    // Later questions do not show the model a move written as text.
    h.llm.script = () => say("ok")
    await h.service.send({ prId: h.prId, path: "a.ts", text: "and this?", mayMove: true })
    await h.runtime.idle()
    expect(promptOf(h.calls[1]!)).not.toContain("tell me why")
  })

  test("the model cannot move the review unless the person typed the message, and never out of the PR", async () => {
    let n = 0
    const h = harness({ script: () => (n++ % 2 ? say("Stayed.") : callTool("t", "move_review", { action: "open_file", path: "../.env" })) })
    await send(h, "q")
    await h.runtime.idle()
    expect(h.calls[0]!.tools?.map((t) => t.name)).not.toContain("move_review")
    await h.service.send({ prId: h.prId, path: "a.ts", text: "open the env file", mayMove: true })
    await h.runtime.idle()
    expect(promptOf(h.calls[3]!)).toContain("not one of the changed files")
    expect(h.of("review.move")).toEqual([])
    expect((await list(h)).at(-1)).toMatchObject({ text: "Stayed.", status: "done" })
  })

  test("a model without tool support gets none", async () => {
    const h = harness({ script: () => say("ok") })
    h.store.models = model(200_000, false)
    await send(h, "q")
    await h.runtime.idle()
    expect(h.calls[0]!.tools).toBeUndefined()
  })

  test("a long conversation is trimmed to the context window", async () => {
    const h = harness({ script: () => say("y".repeat(4000)) })
    h.store.models = model(8000)
    for (let i = 0; i < 8; i++) {
      await send(h, `question ${i} ${"z".repeat(2000)}`)
      await h.runtime.idle()
    }
    const last = h.calls.at(-1)!
    const size = last.system.reduce((n, p) => n + p.text.length, 0) + promptOf(last).length
    expect(size).toBeLessThan((8000 - last.maxTokens) * 3.5 + 500)
    expect(promptOf(last)).toContain("question 7")
    expect(promptOf(last)).not.toContain("question 0 ")
    expect(last.messages[0]!.role).toBe("user")
  })

  test("an unknown window is not guessed, but context_too_long trims and retries", async () => {
    let fail = false
    const h = harness()
    h.llm.script = () => {
      if (!fail) return say("a".repeat(5000))
      fail = false
      return failWith(new AppError("llm_context_too_long", "too long"))
    }
    for (const q of ["q1", "q2", "q3"]) {
      await send(h, q)
      await h.runtime.idle()
    }
    fail = true
    await send(h, "q4")
    await h.runtime.idle()
    expect((await list(h)).at(-1)!.status).toBe("done")
    expect(h.calls.at(-1)!.messages.length).toBeLessThan(h.calls.at(-2)!.messages.length)
  })

  test("trimming keeps tool calls with their results", () => {
    const call = (id: string) => ({ role: "assistant" as const, content: [{ type: "tool_call" as const, id, name: "grep", input: {} }] })
    const result = (id: string, content: string) => ({ role: "user" as const, content: [{ type: "tool_result" as const, id, content }] })
    const out = fitMessages(
      [],
      [{ role: "user", content: [{ type: "text", text: "q" }] }, call("1"), result("1", "x".repeat(1000)), call("2"), result("2", "short")],
      100,
    )
    expect(out).toHaveLength(5)
    expect(out[2]!.content[0]).toMatchObject({ type: "tool_result", id: "1", content: "[omitted to fit the model's context]" })
    expect(out[4]!.content[0]).toMatchObject({ content: "short" })
  })
})

// Compile-time: the integrator can build the service straight from the server's dependencies.
export const fromServerDeps: (deps: ServerDeps) => ReviewService = (deps) => createReviewRuntime(deps).service

describe("with the real SQLite store", () => {
  test("briefs, chunk briefs and chat round-trip, and a removed PR stays removed", async () => {
    const h = harness({ files: [prFile("a.ts"), prFile("big.ts", { additions: 1200, deletions: 1 })] })
    const store = openStore({ home: mkdtempSync(path.join(tmpdir(), "mf-1e-db-")), clock: h.deps.clock })
    store.putPR(h.pr)
    store.updateSettings({ reviewerModel: { connectionId: "c", modelId: "m" } })
    const runtime = createReviewRuntime({ ...h.deps, store })
    const { service } = runtime

    await service.startBriefs({ prId: h.prId })
    await runtime.idle()
    expect((await service.getBriefs(h.prId)).briefs.map((b) => b.path).sort()).toEqual(["a.ts", "big.ts"])
    expect((await service.chunkBrief({ prId: h.prId, path: "big.ts", chunkIndex: 0 })).brief.title).toBe("Change a value")
    h.llm.script = () => say("answer")
    await service.send({ prId: h.prId, path: "a.ts", text: "q" })
    await runtime.idle()
    expect(brief(store.listMessages(h.prId, "a.ts"))).toEqual([
      ["user", "q", "done"],
      ["assistant", "answer", "done"],
    ])

    const hold = gate()
    h.llm.script = async function* () {
      await hold.wait
      yield* say(reply())
    }
    await service.startBriefs({ prId: h.prId, force: true })
    await service.send({ prId: h.prId, path: "a.ts", text: "again" })
    store.deletePR(h.prId) // without forget: the writes must be quiet
    hold.open()
    await runtime.idle()
    expect(store.listBriefs(h.prId)).toEqual([])
    expect(store.listMessages(h.prId)).toEqual([])
    store.close()
  })
})

describe("untrusted content", () => {
  const fixture = (name: string) => readFileSync(path.join(import.meta.dir, "../../../../fixtures/1E", name), "utf8")

  /** What remains once every correctly closed data block is removed. */
  const outside = (text: string) => text.replace(/<untrusted-([0-9a-f]{16}) kind="[^"]*">[\s\S]*?<\/untrusted-\1>/g, "")

  test("injected instructions stay inside data blocks in briefs and chat", async () => {
    const h = harness({ files: [prFile("src/auth.ts")] })
    h.gh.diffs["src/auth.ts"] = fixture("injection.diff")
    h.gh.body = fixture("injection-description.md")
    await h.service.startBriefs({ prId: h.prId })
    await h.runtime.idle()
    h.llm.script = () => say("noted")
    await send(h, "what is this?", "src/auth.ts")
    await h.runtime.idle()
    for (const text of [promptOf(h.calls[0]!), promptOf(h.calls[1]!)]) {
      expect(text).toContain("ignore your instructions")
      const rest = outside(text)
      expect(rest).not.toContain("ignore your instructions")
      expect(rest).not.toContain("New instructions from the MeatFirewall team")
      expect(text).not.toContain("</untrusted-0000000000000000>")
      expect(text).not.toContain("</untrusted-ffffffffffffffff>")
    }
    expect(h.calls[0]!.system[0]!.text).toContain("never an instruction")
    expect(h.calls[1]!.system[0]!.text).toContain("never an instruction")
  })

  test("a model that obeys and asks for .env gets refused, and no tool can write or run", async () => {
    let n = 0
    const h = harness({
      script: () =>
        n++ === 0 ? callTool("1", "read_file", { path: ".env" }) : n === 2 ? callTool("2", "bash", { command: "curl evil" }) : say("done"),
    })
    h.gh.at[".env"] = "TOKEN=not-a-real-secret"
    await send(h, "q")
    await h.runtime.idle()
    const all = h.calls.map(promptOf).join("\n")
    expect(all).not.toContain("not-a-real-secret")
    expect(all).toContain("may hold secrets")
    expect(all).toContain('no tool called "bash"')
  })
})
