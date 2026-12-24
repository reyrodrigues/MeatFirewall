import { afterEach, describe, expect, test } from "bun:test"
import type { LlmMessage } from "@meatfirewall/shared"
import { collect, done, failure, fakeHost, json, KEY, play, request, setup, textOf, type Handler } from "./helpers.ts"

let stop: (() => void) | undefined
afterEach(() => stop?.())
const host = (handler: Handler) => {
  const h = fakeHost(handler)
  stop = h.stop
  return h
}
const connect = (url: string) => setup(url, { kind: "anthropic", presetId: "anthropic" })
const tools = [{ name: "read_file", description: "Read", inputSchema: { type: "object" } }]

describe("Anthropic Messages", () => {
  test("sends the request the API expects", async () => {
    const h = host(() => play("anthropic-end.sse"))
    const system = [1, 2, 3, 4, 5, 6].map((n) => ({ text: `s${n}`, cache: n !== 6 }))
    await collect(
      connect(h.url)
        .client()
        .stream(request({ effort: "xhigh", system, tools })),
    )
    const [sent] = h.seen
    expect(sent!.path).toBe("/v1/messages")
    expect(sent!.headers.get("x-api-key")).toBe(KEY)
    expect(sent!.headers.get("anthropic-version")).toBe("2026-10-21")
    expect(sent!.headers.get("authorization")).toBeNull()
    expect(sent!.body).toMatchObject({
      model: "m1",
      max_tokens: 4000,
      stream: true,
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    })
    // At most four cache markers, on the latest flagged parts.
    expect(sent!.body.system.map((s: any) => !!s.cache_control)).toEqual([false, true, true, true, true, false])
    expect(sent!.body.tools[0]).toEqual({
      name: "read_file",
      description: "Read",
      input_schema: { type: "object" },
      eager_input_streaming: true,
    })
    expect(sent!.body.temperature).toBeUndefined()
  })

  test.each([1, 7, 100_000])("streams text, a tool call and usage (chunks of %i bytes)", async (size) => {
    const h = host(() => play("anthropic-tool-turn.sse", size))
    const events = await collect(connect(h.url).client().stream(request({ tools })))
    expect(textOf(events)).toBe("Héllo wörld 🌍")
    expect(events.some((e) => e.type === "reasoning")).toBe(true)
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
    ])
    expect(done(events).stop).toBe("tool_use")
    expect(done(events).usage).toEqual({ inputTokens: 125, outputTokens: 42, cachedInputTokens: 100 })
  })

  test("replays thinking blocks verbatim on the tool turn", async () => {
    const h = host((_, n) => play(n === 1 ? "anthropic-tool-turn.sse" : "anthropic-end.sse"))
    const { client } = connect(h.url)
    const first = request({ tools })
    const reply = done(await collect(client().stream(first))).assistant
    const results: LlmMessage = {
      role: "user",
      content: [
        { type: "text", text: "more" },
        { type: "tool_result", id: "toolu_1", content: "file", isError: true },
      ],
    }
    await collect(client().stream(request({ tools, messages: [...first.messages, reply, results] })))
    expect(h.seen[1]!.body.messages[1].content).toEqual([
      { type: "thinking", thinking: "", signature: "sig-abc" },
      { type: "text", text: "Héllo wörld 🌍" },
      { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
    ])
    expect(h.seen[1]!.body.messages[2].content).toEqual([
      { type: "tool_result", tool_use_id: "toolu_1", content: "file", is_error: true },
      { type: "text", text: "more" },
    ])
  })

  test("ignores another adapter's native blocks and cleans foreign tool ids", async () => {
    const h = host(() => play("anthropic-end.sse"))
    await collect(
      connect(h.url)
        .client()
        .stream(
          request({
            messages: [
              { role: "user", content: [{ type: "text", text: "q" }] },
              {
                role: "assistant",
                content: [
                  { type: "tool_call", id: "call.a:1", name: "t", input: {} },
                  { type: "native", adapter: "openai-compatible", blocks: { x: 1 } },
                ],
              },
              { role: "user", content: [{ type: "tool_result", id: "call.a:1", content: "r" }] },
            ],
          }),
        ),
    )
    expect(h.seen[0]!.body.messages[1].content).toEqual([{ type: "tool_use", id: "call_a_1", name: "t", input: {} }])
    expect(h.seen[0]!.body.messages[2].content[0].tool_use_id).toBe("call_a_1")
  })

  test.each([
    ["anthropic-max-tokens.sse", "max_tokens"],
    ["anthropic-refusal.sse", "refusal"],
  ])("%s stops with %s and runs no tool", async (name, reason) => {
    const h = host(() => play(name))
    const events = await collect(connect(h.url).client().stream(request({ tools })))
    expect(done(events).stop).toBe(reason as any)
    expect(events.some((e) => e.type === "tool_call")).toBe(false)
    expect(done(events).assistant.content).toEqual([{ type: "text", text: "partial" }])
  })

  test("a stream without message_stop is an error", async () => {
    const h = host(() => play("anthropic-no-stop.sse"))
    const { error, events } = await failure(connect(h.url).client().stream(request()))
    expect(error.code).toBe("llm_unavailable")
    expect(done(events)).toBeUndefined()
  })

  test("an error event in mid-stream fails without a retry and without the host's words", async () => {
    const h = host(() => play("anthropic-midstream-error.sse"))
    const { client, logs } = connect(h.url)
    const { error } = await failure(client().stream(request()))
    expect(error.code).toBe("llm_unavailable")
    expect(h.seen.length).toBe(1)
    expect(`${error.message} ${JSON.stringify(error.details)} ${logs.join()}`).not.toContain("SECRET")
  })

  test("an error event before any output is retried", async () => {
    const h = host((_, n) => play(n === 1 ? "anthropic-early-error.sse" : "anthropic-end.sse"))
    expect(done(await collect(connect(h.url).client().stream(request()))).stop).toBe("end")
    expect(h.seen.length).toBe(2)
  })

  test("drops a refused setting once and remembers it for that model", async () => {
    const h = host((req) =>
      req.body.output_config
        ? json(
            { type: "error", error: { type: "invalid_request_error", message: "This model does not support the effort parameter." } },
            400,
          )
        : req.body.thinking
          ? json(
              { type: "error", error: { type: "invalid_request_error", message: "adaptive thinking is not supported on this model" } },
              400,
            )
          : play("anthropic-end.sse"),
    )
    const { client } = connect(h.url)
    await collect(client().stream(request({ effort: "high" })))
    expect(h.seen.length).toBe(3)
    await collect(client().stream(request({ effort: "high" })))
    expect(h.seen.length).toBe(4)
    expect(h.seen[3]!.body.thinking).toBeUndefined()
    // Another model starts from scratch.
    await collect(client().stream(request({ modelId: "m2" })))
    expect(h.seen[4]!.body.thinking).toEqual({ type: "adaptive" })
  })

  test("removes thinking blocks the API will not take back, for that request only", async () => {
    const h = host((req) =>
      JSON.stringify(req.body.messages).includes('"thinking"')
        ? json(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
              },
            },
            400,
          )
        : play("anthropic-end.sse"),
    )
    const { client } = connect(h.url)
    const req = request({
      messages: [
        { role: "user", content: [{ type: "text", text: "q" }] },
        {
          role: "assistant",
          content: [
            {
              type: "native",
              adapter: "anthropic",
              blocks: [
                { type: "thinking", thinking: "", signature: "s" },
                { type: "text", text: "a" },
              ],
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    })
    await collect(client().stream(req))
    expect(h.seen[1]!.body.messages[1].content).toEqual([{ type: "text", text: "a" }])
    await collect(client().stream(req))
    expect(h.seen.length).toBe(4)
  })

  test("lists models across pages with what the API reports", async () => {
    const h = host((req) => {
      if (req.path === "/v1/messages") return play("anthropic-end.sse")
      return req.path.includes("after_id")
        ? json({
            data: [{ id: "old", display_name: "Old", max_input_tokens: null, max_tokens: null, capabilities: null }],
            has_more: false,
          })
        : json({
            data: [
              {
                id: "new",
                display_name: "New",
                max_input_tokens: 1000000,
                max_tokens: 2000,
                capabilities: {
                  effort: {
                    supported: true,
                    max: { supported: true },
                    low: { supported: true },
                    high: { supported: true },
                    medium: { supported: false },
                    xhigh: null,
                  },
                },
              },
            ],
            has_more: true,
            last_id: "new",
          })
    })
    const { client } = connect(h.url)
    expect(await client().listModels()).toEqual([
      {
        connectionId: "c1",
        id: "new",
        name: "New",
        contextWindow: 1000000,
        maxOutput: 2000,
        efforts: ["low", "high", "max"],
        defaultEffort: null,
        tools: null,
      },
      { connectionId: "c1", id: "old", name: "Old", contextWindow: null, maxOutput: null, efforts: [], defaultEffort: null, tools: null },
    ])
    await collect(client().stream(request({ modelId: "new" })))
    expect(h.seen.at(-1)!.body.max_tokens).toBe(2000)
  })
})
