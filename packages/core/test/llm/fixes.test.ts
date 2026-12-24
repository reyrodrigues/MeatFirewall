import { afterEach, describe, expect, test } from "bun:test"
import type { LlmClient, LlmEvent } from "@meatfirewall/shared"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { HEARTBEAT, PROGRESS } from "../../src/llm/adapter.ts"
import { callModel } from "../../src/review/llm-call.ts"
import { collect, failure, fakeHost, json, request, setup, sse, textOf, type Handler } from "./helpers.ts"

process.env.MEATFIREWALL_HOME ??= mkdtempSync(path.join(tmpdir(), "mf-llm-"))

const hosts: { stop(): void }[] = []
const host = (handler: Handler) => {
  const h = fakeHost(handler)
  hosts.push(h)
  return h
}
afterEach(() => hosts.splice(0).forEach((h) => h.stop()))

const ev = (o: { type: string } & Record<string, unknown>) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`
const started = ev({ type: "message_start", message: { usage: { input_tokens: 1 } } })
const thinking = ev({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })
const answered = [
  ev({ type: "content_block_stop", index: 0 }),
  ev({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
  ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } }),
  ev({ type: "content_block_stop", index: 1 }),
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
  ev({ type: "message_stop" }),
].join("")
const chunk = (content: string, finish: string | null) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`
const ok = () => sse(chunk("hi", "stop") + "data: [DONE]\n\n")

describe("3: keep-alives", () => {
  // Each event resets the idle timers, so what matters is that keep-alives become events.
  const beats = async (s: ReturnType<typeof setup>) =>
    (await collect(s.client().stream(request()))).filter((e) => e.type === "reasoning").length

  test("Anthropic pings are passed on", async () => {
    const h = host(() => sse(started + thinking + ev({ type: "ping" }).repeat(8) + answered, 1000))
    expect(await beats(setup(h.url, { presetId: "anthropic", kind: "anthropic" }))).toBeGreaterThanOrEqual(9)
  })

  test("OpenAI-compatible comments are passed on", async () => {
    const h = host(() => sse(": keep-alive\n\n".repeat(8) + chunk("done", "stop") + "data: [DONE]\n\n", 1000))
    expect(await beats(setup(h.url))).toBeGreaterThanOrEqual(8)
  })

  test("a ping does not stop an early failure from being retried", async () => {
    const error = ev({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })
    const h = host((_, n) => sse(n === 1 ? started + ev({ type: "ping" }) + error : started + thinking + answered))
    const events = await collect(setup(h.url, { presetId: "anthropic", kind: "anthropic" }).client().stream(request()))
    expect(textOf(events)).toBe("done")
    expect(h.seen).toHaveLength(2)
  })
})

describe("reasoning is passed on as it is written", () => {
  const thoughts = (events: LlmEvent[]) => events.flatMap((e) => (e.type === "reasoning" && e.delta ? [e.delta] : [])).join("")
  const piece = (delta: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  const end = chunk("done", "stop") + "data: [DONE]\n\n"

  test.each([
    ["reasoning_content", piece({ reasoning_content: "let me " }) + piece({ reasoning_content: "see" })],
    ["reasoning", piece({ reasoning: "let me " }) + piece({ reasoning: "see" })],
    [
      "reasoning_details",
      piece({ reasoning_details: [{ type: "reasoning.text", index: 0, text: "let me " }] }) +
        piece({ reasoning_details: [{ type: "reasoning.text", index: 0, text: "see" }] }),
    ],
    [
      "both fields, once",
      piece({ reasoning: "let me ", reasoning_details: [{ type: "reasoning.text", index: 0, text: "let me " }] }) +
        piece({ reasoning: "see", reasoning_details: [{ type: "reasoning.text", index: 0, text: "see" }] }),
    ],
    ["Mistral's chunks", piece({ content: [{ type: "thinking", thinking: [{ type: "text", text: "let me see" }] }] })],
    ["a <think> tag", chunk("<thi", null) + chunk("nk>let me", null) + chunk(" see</th", null) + chunk("ink>", null)],
  ])("%s", async (_name, sent) => {
    const events = await collect(
      setup(host(() => sse(sent + end)).url)
        .client()
        .stream(request()),
    )
    expect(thoughts(events)).toBe("let me see")
    expect(textOf(events)).toBe("done")
  })

  const claude = (url: string) => setup(url, { presetId: "anthropic", kind: "anthropic" })
  test("Anthropic is asked for the summary only when it is shown", async () => {
    const said = ev({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "let me see" } })
    const h = host(() => sse(started + thinking + said + answered))
    const { client } = claude(h.url)
    expect(thoughts(await collect(client().stream(request({ showReasoning: true }))))).toBe("let me see")
    await collect(client().stream(request()))
    expect(h.seen.map((r) => r.body.thinking)).toEqual([{ type: "adaptive", display: "summarized" }, { type: "adaptive" }])
  })

  test("a model that does not know the setting still thinks", async () => {
    const h = host((r) =>
      r.body.thinking?.display
        ? json(
            {
              type: "error",
              error: { type: "invalid_request_error", message: "thinking.adaptive.display: Extra inputs are not permitted" },
            },
            400,
          )
        : sse(started + thinking + answered),
    )
    expect(
      textOf(
        await collect(
          claude(h.url)
            .client()
            .stream(request({ showReasoning: true })),
        ),
      ),
    ).toBe("done")
    expect(h.seen.at(-1)!.body.thinking).toEqual({ type: "adaptive" })
  })
})

const MINUTE = 60_000
const doneEvent: LlmEvent = {
  type: "done",
  stop: "end",
  usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
  assistant: { role: "assistant", content: [] },
}

/** A model call on a clock that the stream itself moves: each step is [minutes later, event]. */
function timed(steps: [number, LlmEvent][]) {
  let now = 0
  const client = {
    async *stream() {
      for (const [minutes, event] of steps) {
        now += minutes * MINUTE
        yield event
      }
    },
  } as unknown as LlmClient
  return callModel(client, request(), { signal: new AbortController().signal, idleMs: 5 * MINUTE, now: () => now })
}

describe("A: a host that only keeps the connection open", () => {
  const beat = (minutes: number): [number, LlmEvent] => [minutes, HEARTBEAT]

  test("is given up after 20 minutes, saying why", async () => {
    await expect(timed([beat(8), beat(8), beat(8), [0, doneEvent]])).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("20 minutes"),
    })
  })

  test("any real event starts the 20 minutes again", async () => {
    for (const real of [{ type: "reasoning" }, { type: "text", delta: "a" }, PROGRESS] as LlmEvent[]) {
      await expect(timed([beat(15), [1, real], beat(15), [1, real], beat(15), [0, doneEvent]])).resolves.toMatchObject({ stop: "end" })
    }
  })

  for (const [kind, only] of [
    ["anthropic", ev({ type: "ping" })],
    ["openai-compatible", ": keep-alive\n\n"],
  ] as const) {
    test(`ends a real ${kind} stream of nothing but keep-alives, and the connection test too`, async () => {
      // Keeps sending, for as long as anyone listens.
      const forever = () =>
        new ReadableStream({
          async pull(c) {
            await Bun.sleep(5)
            c.enqueue(new TextEncoder().encode(only))
          },
        })
      const h = host(() => new Response(forever(), { headers: { "content-type": "text/event-stream" } }))
      const s = setup(h.url, { kind, presetId: kind === "anthropic" ? "anthropic" : "custom" }, { quietTimeoutMs: 50 })
      // Every reading of this clock is later, so no real time has to pass.
      let now = 0
      const call = callModel(s.client(), request(), {
        signal: new AbortController().signal,
        idleMs: 30_000,
        quietMs: 50,
        now: () => (now += 10),
      })
      await expect(call).rejects.toMatchObject({ code: "timeout" })
      expect(await s.client().test("m1")).toMatchObject({ ok: false, error: { code: "timeout" } })
    })
  }

  test("real events in an adapter are told apart from keep-alives", async () => {
    const tool = ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "f", input: {} } })
    const delta = (index: number, d: Record<string, unknown>) => ev({ type: "content_block_delta", index, delta: d })
    const h = host(() =>
      sse(
        started +
          thinking +
          delta(0, { type: "thinking_delta", thinking: "" }) +
          delta(0, { type: "signature_delta", signature: "s" }) +
          ev({ type: "ping" }) +
          tool +
          delta(1, { type: "input_json_delta", partial_json: "{}" }) +
          ev({ type: "message_delta", delta: { stop_reason: "tool_use" } }) +
          ev({ type: "message_stop" }),
        1000,
      ),
    )
    const events = await collect(setup(h.url, { presetId: "anthropic", kind: "anthropic" }).client().stream(request()))
    expect(events.filter((e) => e.type === "reasoning").map((e) => e !== HEARTBEAT)).toEqual([true, true, true, false, true])
  })
})

describe("B: Qwen's insufficient_quota", () => {
  const body = {
    error: {
      message: "You exceeded your current quota, please check your plan and billing details.",
      type: "insufficient_quota",
      code: "insufficient_quota",
    },
  }

  for (const [name, over, baseUrl] of [
    ["by preset", { presetId: "qwen" }, undefined],
    ["by host name", { presetId: "custom" }, "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"],
  ] as const) {
    test(`is throttling, retried, known ${name}`, async () => {
      const h = host((_, n) => (n === 1 ? json(body, 429) : ok()))
      const s = setup(baseUrl ?? h.url, over, { fetch: (_url, init) => fetch(`${h.url}/chat/completions`, init) })
      expect(textOf(await collect(s.client().stream(request())))).toBe("hi")
      expect(h.seen).toHaveLength(2)
    })
  }

  test("that keeps coming is a rate limit, which does not stop a run", async () => {
    const h = host(() => json(body, 429))
    expect((await failure(setup(h.url, { presetId: "qwen" }).client().stream(request()))).error.code).toBe("llm_rate_limit")
  })

  test("but an unpaid account still does", async () => {
    const h = host(() =>
      json({ error: { code: "Arrearage", message: "Access denied, please make sure your account is in good standing." } }, 403),
    )
    expect((await failure(setup(h.url, { presetId: "qwen" }).client().stream(request()))).error.code).toBe("llm_auth")
  })
})

describe("6: refused settings and tools", () => {
  const tools = [{ name: "read_file", description: "d", inputSchema: { type: "object" } }]
  const MESSAGE =
    "Function tools with reasoning_effort are not supported for gpt-5.4 in /v1/chat/completions. Please use /v1/responses instead."
  const refuse = () => json({ error: { message: MESSAGE, type: "invalid_request_error", param: "reasoning_effort" } }, 400)

  test("an effort refused for a tool request is still sent with briefs", async () => {
    const h = host((r) => (r.body.tools && r.body.reasoning_effort ? refuse() : ok()))
    const client = setup(h.url, { presetId: "openai" }).client()
    for (const over of [{}, { tools }, {}]) await collect(client.stream(request({ effort: "high", ...over })))
    expect(h.seen.map((x) => x.body.reasoning_effort)).toEqual(["high", "high", undefined, "high"])
  })

  test("a host that refuses tools either way still answers, without them", async () => {
    const h = host((r) => (r.body.tools ? refuse() : ok()))
    const client = setup(h.url, { presetId: "openai" }).client()
    expect(textOf(await collect(client.stream(request({ tools, effort: "high" }))))).toBe("hi")
    expect(textOf(await collect(client.stream(request({ tools }))))).toBe("hi")
  })
})

describe("11: billing sent as 429", () => {
  test("is an account problem, not a rate limit", async () => {
    const h = host(() => json({ error: { message: "You exceeded your current quota", code: "insufficient_quota" } }, 429))
    const { error } = await failure(setup(h.url).client().stream(request()))
    expect(error.code).toBe("llm_auth")
    expect(error.message).toContain("no credit")
    expect(h.seen).toHaveLength(1)
  })
})
