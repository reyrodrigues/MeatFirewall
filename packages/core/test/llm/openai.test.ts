import { afterEach, describe, expect, test } from "bun:test"
import type { Connection, LlmMessage } from "@meatfirewall/shared"
import { collect, done, failure, fakeHost, json, KEY, play, request, setup, sse, textOf, type Handler } from "./helpers.ts"

let stop: (() => void) | undefined
afterEach(() => stop?.())
const host = (handler: Handler) => {
  const h = fakeHost(handler)
  stop = h.stop
  return h
}
const tools = [{ name: "read_file", description: "Read", inputSchema: { type: "object" } }]
const unsupported = (message: string, status = 400) => json({ error: { message, type: "invalid_request_error" } }, status)
const results = (...ids: string[]): LlmMessage => ({
  role: "user",
  content: ids.map((id) => ({ type: "tool_result" as const, id, content: "r" })),
})
const run = async (name: string, over: Partial<Connection> = {}) => {
  const h = host(() => play(name))
  return collect(setup(h.url, over).client().stream(request({ tools })))
}

describe("OpenAI-compatible chat completions", () => {
  test("sends the request the API expects", async () => {
    const h = host(() => play("openai-no-usage.sse"))
    await collect(
      setup(h.url)
        .client()
        .stream(request({ effort: "low", tools, system: [{ text: "a", cache: true }, { text: "b" }] })),
    )
    const [sent] = h.seen
    expect(sent!.path).toBe("/v1/chat/completions")
    expect(sent!.headers.get("authorization")).toBe(`Bearer ${KEY}`)
    expect(sent!.body).toMatchObject({
      model: "m1",
      stream: true,
      max_tokens: 4000,
      reasoning_effort: "low",
      stream_options: { include_usage: true },
    })
    expect(sent!.body.messages).toEqual([
      { role: "system", content: "a\n\nb" },
      { role: "user", content: "SECRET-PROMPT" },
    ])
    expect(sent!.body.tools[0]).toEqual({
      type: "function",
      function: { name: "read_file", description: "Read", parameters: { type: "object" } },
    })
    expect(sent!.body.provider).toBeUndefined()
  })

  test.each([1, 11, 100_000])("assembles interleaved tool-call fragments (chunks of %i bytes)", async (size) => {
    const h = host(() => play("openai-tool-turn.sse", size))
    const events = await collect(setup(h.url).client().stream(request({ tools })))
    expect(textOf(events)).toBe("Reading — two files.")
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", id: "call_a", name: "read_file", input: { path: "a.ts" } },
      { type: "tool_call", id: "call_b", name: "grep", input: { q: "é" } },
    ])
    expect(done(events).usage).toEqual({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 64 })
    expect(textOf(events)).not.toContain("think")
  })

  test("replays reasoning to the same host and model only", async () => {
    const h = host((_, n) => play(n === 1 ? "openai-tool-turn.sse" : "openai-no-usage.sse"))
    const { client } = setup(h.url)
    const first = request({ tools })
    const reply = done(await collect(client().stream(first))).assistant
    const messages = [...first.messages, reply, results("call_a", "call_b")]
    await collect(client().stream(request({ tools, messages })))
    await collect(client().stream(request({ tools, messages, modelId: "other" })))
    const sent = h.seen[1]!.body.messages
    expect(sent[1]).toMatchObject({ role: "assistant", content: "Reading — two files.", reasoning_content: "Let me think." })
    expect(sent[1].tool_calls[0]).toEqual({ id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } })
    expect(sent.slice(2)).toEqual([
      { role: "tool", tool_call_id: "call_a", content: "r" },
      { role: "tool", tool_call_id: "call_b", content: "r" },
    ])
    expect(h.seen[2]!.body.messages[1].reasoning_content).toBeUndefined()
  })

  test("merges reasoning_details and sends them back", async () => {
    const h = host((_, n) => play(n === 1 ? "openai-details.sse" : "openai-no-usage.sse"))
    const { client } = setup(h.url)
    const first = request({ tools })
    const reply = done(await collect(client().stream(first))).assistant
    await collect(client().stream(request({ tools, messages: [...first.messages, reply, results("call_a")] })))
    expect(h.seen[1]!.body.messages[1].reasoning_details).toEqual([
      { type: "reasoning.text", index: 0, text: "ab", format: "x", signature: "s1" },
    ])
    expect(h.seen[1]!.body.messages[1].reasoning).toBeUndefined()
  })

  test("sends a Gemini thought signature back, and reads a tool turn reported as stop", async () => {
    const h = host((_, n) => play(n === 1 ? "openai-gemini.sse" : "openai-no-usage.sse"))
    const { client } = setup(h.url, { presetId: "gemini" })
    const first = request({ tools })
    const events = await collect(client().stream(first))
    expect(done(events).stop).toBe("tool_use")
    await collect(client().stream(request({ tools, messages: [...first.messages, done(events).assistant, results("function-call-1")] })))
    expect(h.seen[1]!.body.messages[1].tool_calls[0].extra_content).toEqual({ google: { thought_signature: "GSIG" } })
  })

  test("reads Mistral's thinking chunks and replays them inside content", async () => {
    const h = host((_, n) => play(n === 1 ? "openai-mistral.sse" : "openai-no-usage.sse"))
    const { client } = setup(h.url, { presetId: "mistral" })
    const first = request()
    const events = await collect(client().stream(first))
    expect(textOf(events)).toBe("Answer")
    await collect(client().stream(request({ messages: [...first.messages, done(events).assistant, ...first.messages] })))
    expect(h.seen[1]!.body.messages[1].content).toEqual([
      { type: "thinking", thinking: [{ type: "text", text: "hmm ok" }] },
      { type: "text", text: "Answer" },
    ])
  })

  test("keeps leading <think> text out of the answer", async () => {
    const events = await run("openai-think-tags.sse")
    expect(textOf(events)).toBe("The answer <b>")
    expect(done(events).assistant.content).toEqual([{ type: "text", text: "The answer <b>" }])
  })

  test.each(["openai-no-usage.sse", "openai-no-done.sse"])("%s succeeds", async (name) => {
    const events = await run(name)
    expect(done(events)).toMatchObject({ stop: "end", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } })
  })

  test.each(["openai-done-without-finish.sse", "openai-cut.sse", "openai-error-chunk.sse"])(
    "%s is an error, not a success",
    async (name) => {
      const h = host(() => play(name))
      const { error, events } = await failure(setup(h.url).client().stream(request()))
      expect(error.code).toBe("llm_unavailable")
      expect(done(events)).toBeUndefined()
      expect(`${error.message}${JSON.stringify(error.details)}`).not.toContain("SECRET")
    },
  )

  test("a length stop runs no tool", async () => {
    const events = await run("openai-length.sse")
    expect(done(events).stop).toBe("max_tokens")
    expect(events.some((e) => e.type === "tool_call")).toBe(false)
    expect(done(events).assistant.content).toEqual([{ type: "text", text: "cut" }])
  })

  test("uses max_completion_tokens when max_tokens is refused", async () => {
    const h = host((req) =>
      req.body.max_tokens
        ? unsupported("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.")
        : play("openai-no-usage.sse"),
    )
    const { client } = setup(h.url)
    await collect(client().stream(request()))
    await collect(client().stream(request()))
    expect(h.seen.map((s) => Object.keys(s.body).find((k) => k.startsWith("max")))).toEqual([
      "max_tokens",
      "max_completion_tokens",
      "max_completion_tokens",
    ])
  })

  test("a number over the limit is not a reason to rename it", async () => {
    const h = host(() => unsupported("max_tokens is too large: 4000. This model supports at most 100."))
    const { error } = await failure(setup(h.url).client().stream(request()))
    expect(error.code).toBe("invalid_input")
    expect(h.seen.length).toBe(1)
  })

  test("drops each refused setting once", async () => {
    const h = host((req) =>
      req.body.stream_options
        ? unsupported("Unrecognized request argument supplied: stream_options")
        : req.body.reasoning_effort
          ? unsupported("body.reasoning_effort: Extra inputs are not permitted", 422)
          : req.body.tools
            ? unsupported("registry.ollama.ai/library/x does not support tools")
            : play("openai-no-usage.sse"),
    )
    const { client } = setup(h.url)
    await collect(client().stream(request({ effort: "high", tools })))
    expect(h.seen.length).toBe(4)
    await collect(client().stream(request({ effort: "high", tools })))
    expect(h.seen.length).toBe(5)
  })

  test("gives up when the host still refuses after the setting is gone", async () => {
    const h = host(() => unsupported("stream_options is bad"))
    const { error } = await failure(setup(h.url).client().stream(request()))
    expect(error.code).toBe("invalid_input")
    expect(h.seen.length).toBe(2)
  })

  test("stops replaying reasoning to a host that rejects the field", async () => {
    const h = host((req, n) =>
      n === 1
        ? play("openai-tool-turn.sse")
        : req.body.messages.some((m: any) => m.reasoning_content)
          ? unsupported("property 'messages.1.reasoning_content' is unsupported")
          : play("openai-no-usage.sse"),
    )
    const { client } = setup(h.url)
    const first = request({ tools })
    const reply = done(await collect(client().stream(first))).assistant
    const next = request({ tools, messages: [...first.messages, reply, results("call_a", "call_b")] })
    await collect(client().stream(next))
    await collect(client().stream(next))
    expect(h.seen.length).toBe(4)
  })

  test("an in-stream error with a status code is classified by it", async () => {
    const h = host(() => sse('data: {"error":{"code":429,"message":"busy"}}\n\n'))
    expect((await failure(setup(h.url, {}, { maxRetries: 0 }).client().stream(request()))).error.code).toBe("llm_rate_limit")
  })

  test("never drops a privacy setting", async () => {
    const h = host(() => unsupported("Unrecognized argument: provider"))
    const { error } = await failure(
      setup(h.url, { presetId: "openrouter", zdrOnly: true })
        .client()
        .stream(request({ effort: "low" })),
    )
    expect(error.code).toBe("invalid_input")
    expect(h.seen.length).toBe(1)
    expect(h.seen[0]!.body).toMatchObject({ provider: { zdr: true, data_collection: "deny" }, reasoning: { effort: "low" } })
  })

  test("reads model details only where the host states them", async () => {
    const h = host(() =>
      json({
        data: [
          {
            id: "a/b",
            name: "B",
            context_length: 200000,
            top_provider: { max_completion_tokens: 8000 },
            supported_parameters: ["tools"],
            reasoning: { supported_efforts: ["max", "high", "low"], default_effort: "high" },
          },
          { id: "bare" },
          { id: "embed", type: "embedding" },
          { id: "mistralish", max_context_length: 32000, capabilities: { completion_chat: true, function_calling: false } },
          { id: "deep", context_window: 1000, max_output_tokens: 100, effort: { supported_levels: ["max", "low"] } },
        ],
      }),
    )
    const listed = await setup(h.url, { manualModels: ["typed", "bare"] })
      .client()
      .listModels()
    expect(listed.map((m) => [m.id, m.contextWindow, m.maxOutput, m.efforts, m.defaultEffort, m.tools])).toEqual([
      ["a/b", 200000, 8000, ["low", "high", "max"], "high", true],
      ["bare", null, null, [], null, null],
      ["mistralish", 32000, null, [], null, false],
      ["deep", 1000, 100, ["low", "max"], null, null],
      ["typed", null, null, [], null, null],
    ])
  })

  test("a manual-list host returns the typed ids without asking", async () => {
    const h = host(() => json({ data: [{ id: "base-model" }] }))
    const listed = await setup(h.url, { presetId: "azure-openai", manualModels: ["my-deployment"] })
      .client()
      .listModels()
    expect(listed.map((m) => m.id)).toEqual(["my-deployment"])
    expect(h.seen.length).toBe(0)
  })
})

test("a host that reuses index 0 for every call keeps their arguments apart", async () => {
  const piece = (id: string | undefined, name: string | undefined, args: string) => ({
    choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: args } }] } }],
  })
  const h = host(() =>
    sse(
      [
        piece("a", "read_file", '{"path":'),
        piece(undefined, undefined, '"a.ts"}'),
        piece("b", "read_file", '{"path":'),
        piece(undefined, undefined, '"b.ts"}'),
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]
        .map((e) => `data: ${JSON.stringify(e)}\n\n`)
        .join("") + "data: [DONE]\n\n",
    ),
  )
  const events = await collect(setup(h.url).client().stream(request({ tools })))
  expect(events.filter((e) => e.type === "tool_call").map((e) => (e as { input: unknown }).input)).toEqual([
    { path: "a.ts" },
    { path: "b.ts" },
  ])
})
