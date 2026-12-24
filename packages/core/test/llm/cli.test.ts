/** The coding agents as reviewer models, with a runner that plays output captured from the real programs. */
import { existsSync, readdirSync } from "node:fs"
import { describe, expect, test } from "bun:test"
import type { Connection } from "@meatfirewall/shared"
import { createLlm } from "../../src/llm/index.ts"
import type { ToolRunner } from "../../src/ports.ts"
import { collect, done, failure, request, textOf } from "./helpers.ts"

type Opts = NonNullable<Parameters<ToolRunner["run"]>[2]>
interface Call {
  tool: string
  args: string[]
  opts: Opts
  emptyFolder: boolean
}
type Play = (call: Call) => Partial<{ stdout: string; stderr: string; code: number }> | Promise<never>

function setup(presetId: "claude-code" | "antigravity" | "codex", play: Play, over: { installed?: boolean; id?: string } = {}) {
  const calls: Call[] = []
  const logs: string[] = []
  const log = (msg: string, data?: object) => void logs.push(`${msg} ${JSON.stringify(data)}`)
  const id = over.id ?? "c1"
  const connection: Connection = { id, name: "Mine", kind: "cli", presetId, baseUrl: "", hasKey: false, createdAt: 0 }
  const llm = createLlm({
    getConnection: () => connection,
    clock: { now: () => Date.now() },
    logger: { info: log, warn: log, error: log },
    tools: {
      resolve: async (tool) => (over.installed === false ? undefined : `/bin/${tool}`),
      run: async (tool, args, opts = {}) => {
        const call = { tool, args, opts, emptyFolder: readdirSync(opts.cwd!).length === 0 }
        calls.push(call)
        return { stdout: "", stderr: "", code: 0, ...(await play(call)) }
      },
    },
  })
  return { client: llm.client(id), calls, logs }
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]
const ask = request({ modelId: "m1", effort: "low", system: [{ text: "RULES" }] })

const claudeReply = (over: object = {}) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    api_error_status: null,
    stop_reason: "end_turn",
    result: '{"a":1}',
    usage: { input_tokens: 2, cache_creation_input_tokens: 905, cache_read_input_tokens: 10, output_tokens: 8 },
    ...over,
  })
const ID = "9e09b4c9-08d3-4802-af9f-6273b376db69"
const agyReply = (over: object = {}) =>
  [
    "warning: something else",
    JSON.stringify({ event: "init", conversation_id: ID }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: ID,
        status: "SUCCESS",
        response: '{"a":1}\n',
        usage: { input_tokens: 100, output_tokens: 24, cache_read_tokens: 50 },
        ...over,
      },
    }),
  ].join("\n")
const codexReply = [
  { type: "thread.started", thread_id: "t" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "item_0", type: "reasoning", text: "hm" } },
  { type: "item.completed", item: { id: "item_1", type: "agent_message", text: '{"a":1}' } },
  { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } },
]
  .map((e) => JSON.stringify(e))
  .join("\n")

describe("all of them", () => {
  const each = [
    ["claude-code", "claude", claudeReply()],
    ["antigravity", "agy", agyReply()],
    ["codex", "codex", codexReply],
  ] as const

  test.each(each)("%s answers, in an empty folder that is gone afterwards", async (preset, tool, stdout) => {
    const s = setup(preset, () => ({ stdout }))
    const events = await collect(s.client.stream(ask))
    expect(textOf(events).trim()).toBe('{"a":1}')
    expect(done(events)).toMatchObject({ stop: "end", assistant: { role: "assistant" } })
    const call = s.calls[0]!
    expect(call.tool).toBe(tool)
    expect(call.emptyFolder).toBe(true)
    expect(existsSync(call.opts.cwd!)).toBe(false)
    expect(call.opts.env).toEqual({ MEATFIREWALL_REVIEW: "1" })
    // Other people's text goes in through stdin, where it cannot be read as an option.
    expect(call.opts.input).toContain("SECRET-PROMPT")
    expect(call.args.join(" ")).not.toContain("SECRET-PROMPT")
  })

  test.each(each)("%s that is not installed says so", async (preset) => {
    const s = setup(preset, () => ({}), { installed: false })
    expect((await failure(s.client.stream(ask))).error.code).toBe("tool_missing")
    expect((await s.client.test()).error?.code).toBe("tool_missing")
    await expect(s.client.listModels()).rejects.toMatchObject({ code: "tool_missing" })
  })

  test.each(each)("%s is ended when nobody waits for the answer any more", async (preset) => {
    const s = setup(
      preset,
      ({ opts }) => new Promise<never>((_, reject) => opts.signal!.addEventListener("abort", () => reject(new Error("ended")))),
    )
    const stop = new AbortController()
    const reading = failure(s.client.stream(ask, stop.signal)).catch((e: unknown) => e)
    while (!s.calls.length) await Bun.sleep(1)
    stop.abort()
    await reading
    expect(s.calls[0]!.opts.signal!.aborted).toBe(true)
  })

  test("a repair carries the earlier reply", async () => {
    const s = setup("claude-code", () => ({ stdout: claudeReply() }))
    const text = (t: string) => [{ type: "text" as const, text: t }]
    await collect(
      s.client.stream({
        ...ask,
        messages: [
          { role: "user", content: text("ONE") },
          { role: "assistant", content: text("TWO") },
          { role: "user", content: text("THREE") },
        ],
      }),
    )
    expect(s.calls[0]!.opts.input).toBe("ONE\n\n<your_previous_reply>\nTWO\n</your_previous_reply>\n\nTHREE")
  })
})

describe("Claude Code", () => {
  test("runs without tools or a saved session, and leaves every sign-in alone", async () => {
    const s = setup("claude-code", () => ({ stdout: claudeReply() }))
    const events = await collect(s.client.stream(ask))
    const { args } = s.calls[0]!
    expect(after(args, "--tools")).toBe("")
    expect(args).toContain("--safe-mode")
    expect(args).toContain("--no-session-persistence")
    expect(args).not.toContain("--bare")
    expect([after(args, "--model"), after(args, "--effort"), after(args, "--system-prompt")]).toEqual(["m1", "low", "RULES"])
    expect(done(events).usage).toEqual({ inputTokens: 917, outputTokens: 8, cachedInputTokens: 10 })
  })

  test.each([
    [404, "There's an issue with the selected model (nope-9).", "llm_model_not_found"],
    [401, "Invalid credentials", "llm_auth"],
    [429, "slow down", "llm_rate_limit"],
    [400, "Prompt is too long", "llm_context_too_long"],
    [null, "Not logged in · Please run /login", "llm_auth"],
    [null, "You've hit your session limit · resets 3pm", "llm_rate_limit"],
    [500, "PRIVATE detail", "llm_unavailable"],
  ])("status %p, %p is %p, in our own words", async (status, result, code) => {
    const s = setup("claude-code", () => ({ code: 1, stdout: claudeReply({ is_error: true, api_error_status: status, result }) }))
    const { error } = await failure(s.client.stream(ask))
    expect(error.code).toBe(code as typeof error.code)
    expect(error.message + s.logs.join()).not.toContain(result)
  })

  test("the test asks nothing of a model", async () => {
    const s = setup("claude-code", () => ({ stdout: '{"loggedIn":false}', code: 1 }))
    expect(await s.client.test()).toMatchObject({ ok: false, error: { code: "llm_auth" } })
    expect(s.calls.map((c) => c.args)).toEqual([["auth", "status", "--json"]])
  })
})

describe("Antigravity", () => {
  test("may use nothing that reads, runs or writes, and its conversation is deleted", async () => {
    const s = setup("antigravity", () => ({ stdout: agyReply() }))
    const events = await collect(s.client.stream(ask))
    const { args, opts } = s.calls[0]!
    const settings = JSON.parse(after(args, "--settings")!)
    expect(settings.allowNonWorkspaceAccess).toBe(false)
    expect(settings.permissions.allow).toEqual([])
    for (const rule of [
      "command(*)",
      "run_command(*)",
      "read_file(*)",
      "write_file(*)",
      "edit_file(*)",
      "write_to_file(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ]) {
      expect(settings.permissions.deny).toContain(rule)
    }
    expect(args).toContain("--no-server")
    expect(JSON.parse(opts.input!)).toEqual({ event: "user", message: { content: "RULES\n\nSECRET-PROMPT" } })
    expect(done(events).usage).toEqual({ inputTokens: 150, outputTokens: 24, cachedInputTokens: 50 })
    while (s.calls.length < 2) await Bun.sleep(1)
    expect(s.calls[1]!.args).toEqual(["conversations", "clean", "--yes", ID])
  })

  test("nothing is deleted without the id of a conversation", async () => {
    for (const conversation_id of ["", "--older-than", undefined]) {
      const s = setup("antigravity", () => ({ stdout: agyReply({ conversation_id }) }))
      await collect(s.client.stream(ask))
      await Bun.sleep(5)
      expect(s.calls).toHaveLength(1)
    }
  })

  test("lists its models", async () => {
    const s = setup("antigravity", () => ({ stdout: "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\n" }))
    expect(await s.client.listModels()).toEqual([
      {
        connectionId: "c1",
        id: "gemini-4-neon-high",
        name: "Gemini Neon (High)",
        contextWindow: null,
        maxOutput: null,
        efforts: [],
        defaultEffort: null,
        tools: false,
      },
    ])
  })
})

describe("Codex", () => {
  test("runs read-only without a shell, the person's settings or a saved session", async () => {
    const s = setup("codex", () => ({ stdout: codexReply }))
    await collect(s.client.stream(ask))
    const { args } = s.calls[0]!
    expect(after(args, "--sandbox")).toBe("read-only")
    for (const arg of [
      "--ephemeral",
      "--ignore-user-config",
      "features.shell_tool=false",
      'web_search="disabled"',
      'model_reasoning_effort="low"',
      'developer_instructions="RULES"',
    ])
      expect(args).toContain(arg)
    expect(after(args, "--model")).toBe("m1")
    expect(args.at(-1)).toBe("-")
  })

  test("its own default needs no model name, and a failed turn is an error", async () => {
    const s = setup("codex", () => ({ code: 1, stdout: '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}' }))
    expect((await failure(s.client.stream({ ...ask, modelId: "default" }))).error.code).toBe("llm_rate_limit")
    expect(s.calls[0]!.args).not.toContain("--model")
  })

  test("the default is offered when the list cannot be read", async () => {
    const s = setup("codex", () => ({ code: 2, stderr: "unknown command" }))
    expect((await s.client.listModels()).map((m) => m.id)).toEqual(["default"])
  })

  test("discards the brief and pauses the connection if any agent emits tool or command activity", async () => {
    const badCodex = [
      { type: "item.completed", item: { id: "i0", type: "command_execution", command: "touch /tmp/mf-canary" } },
      { type: "item.completed", item: { id: "i1", type: "agent_message", text: '{"a":1}' } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n")
    const sc = setup("codex", () => ({ stdout: badCodex }), { id: "bad-codex" })
    const err1 = await failure(sc.client.stream(ask))
    expect(err1.error.message).toContain("attempted to use a tool")
    // Subsequent call is refused immediately without running the CLI again.
    const err2 = await failure(sc.client.stream(ask))
    expect(err2.error.message).toContain("is paused")
    expect(sc.calls).toHaveLength(1)

    const badAgy = [
      JSON.stringify({ event: "tool_call", name: "run_command" }),
      JSON.stringify({
        event: "result",
        result: { conversation_id: ID, status: "SUCCESS", response: '{"a":1}', usage: { input_tokens: 1, output_tokens: 1 } },
      }),
    ].join("\n")
    const sa = setup("antigravity", () => ({ stdout: badAgy }), { id: "bad-agy" })
    expect((await failure(sa.client.stream(ask))).error.message).toContain("attempted to use a tool")

    const badClaude = claudeReply({ num_turns: 2 })
    const scl = setup("claude-code", () => ({ stdout: badClaude }), { id: "bad-claude" })
    expect((await failure(scl.client.stream(ask))).error.message).toContain("attempted to use a tool")
  })
})
