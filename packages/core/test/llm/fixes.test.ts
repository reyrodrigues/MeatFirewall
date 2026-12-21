import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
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

const enc = new TextEncoder()
/** Sends `head`, then `beat` every 60 ms for half a second, then `tail`. */
const slow = (head: string, beat: string, tail: string) =>
  new Response(
    new ReadableStream({
      async start(c) {
        c.enqueue(enc.encode(head))
        for (let i = 0; i < 8; i++) {
          await Bun.sleep(60)
          c.enqueue(enc.encode(beat))
        }
        c.enqueue(enc.encode(tail))
        c.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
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
const chunk = (content: string, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`
const ok = () => sse(chunk("hi", "stop") + "data: [DONE]\n\n")

describe("3: keep-alives", () => {
  const through = async (s: ReturnType<typeof setup>) => (await callModel(s.client(), request(), { signal: new AbortController().signal, idleMs: 200 })).text

  test("Anthropic pings keep a long thinking phase alive", async () => {
    const h = host(() => slow(started + thinking, ev({ type: "ping" }), answered))
    expect(await through(setup(h.url, { presetId: "anthropic", kind: "anthropic" }))).toBe("done")
  })

  test("OpenAI-compatible comments do too", async () => {
    const h = host(() => slow("", ": keep-alive\n\n", chunk("done", "stop") + "data: [DONE]\n\n"))
    expect(await through(setup(h.url))).toBe("done")
  })

  test("a ping does not stop an early failure from being retried", async () => {
    const error = ev({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })
    const h = host((_, n) => sse(n === 1 ? started + ev({ type: "ping" }) + error : started + thinking + answered))
    const events = await collect(setup(h.url, { presetId: "anthropic", kind: "anthropic" }).client().stream(request()))
    expect(textOf(events)).toBe("done")
    expect(h.seen).toHaveLength(2)
  })
})

describe("6: refused settings and tools", () => {
  const tools = [{ name: "read_file", description: "d", inputSchema: { type: "object" } }]
  const MESSAGE = "Function tools with reasoning_effort are not supported for gpt-5.4 in /v1/chat/completions. Please use /v1/responses instead."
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
