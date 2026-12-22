/**
 * Claude Code, Antigravity and Codex as reviewer models: one run of the person's own, unmodified
 * program per brief, with whatever sign-in it has. This app never reads or passes on credentials.
 *
 * What a run is given comes from pull requests, so it gets no tools it could be talked into using,
 * and works in an empty folder, away from the repository and from session discovery.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AppError, type LlmEvent, type LlmMessage, type LlmRequest, type LlmUsage, type ModelInfo } from "@meatfirewall/shared"
import type { CliTool } from "@meatfirewall/shared/catalogue"
import type { Logger, ToolRunner } from "../ports.ts"
import { sleep } from "../server/async.ts"
import { assistant, count, HEARTBEAT } from "./adapter.ts"

type Listed = Pick<ModelInfo, "id" | "name"> & Partial<ModelInfo>
interface Ran { stdout: string; stderr: string; code?: number | null }
interface Answer { text: string; stop: "end" | "max_tokens" | "refusal"; usage: LlmUsage }
/** What a program said went wrong. Only used to tell failures apart: it is never shown or logged. */
class Failed extends Error {
  constructor(readonly said: string, readonly status?: number) { super("failed") }
}

interface Program {
  signIn: string
  /** Free: asks nothing of a model. */
  signedIn: { args: string[]; ok(ran: Ran): boolean }
  models: Listed[] | { args: string[]; read(stdout: string): Listed[] }
  prepare(req: LlmRequest): { args: string[]; input: string }
  read(ran: Ran): Answer
  /** Arguments that delete what the run left behind. */
  cleanUp?(stdout: string): string[] | undefined
}

const RUN_LIMIT_MS = 15 * 60_000
const HEARTBEAT_MS = 15_000
/** Plan limits last for hours, so a request that hits one is not worth repeating. */
const PLAN_LIMIT_MS = 60 * 60_000

const object = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {})
const string = (v: unknown): string => (typeof v === "string" ? v : "")

function parse(text: string): Record<string, any> {
  try {
    return object(JSON.parse(text))
  } catch {
    return {}
  }
}
/** One JSON object per line. Anything else, such as a warning, is skipped. */
const lines = (stdout: string) => stdout.split("\n").filter((l) => l.startsWith("{")).map(parse)

const systemOf = (req: LlmRequest) => req.system.map((s) => s.text).filter(Boolean).join("\n\n")
const textOf = (m: LlmMessage) => m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n\n")
/** The programs take one message. Only repairing an unusable brief has more than one. */
const promptOf = (req: LlmRequest) =>
  req.messages.map((m) => (m.role === "assistant" ? `<your_previous_reply>\n${textOf(m)}\n</your_previous_reply>` : textOf(m))).join("\n\n")

const claude: Program = {
  signIn: "claude",
  signedIn: { args: ["auth", "status", "--json"], ok: (ran) => parse(ran.stdout).loggedIn === true },
  // It has no command that lists models. These names always stand for the newest of each.
  models: [["opus", "Claude Opus"], ["sonnet", "Claude Sonnet"], ["haiku", "Claude Haiku"], ["fable", "Claude Fable"]].map(([id, name]) => ({
    id: id!, name: `${name} (latest)`, efforts: ["low", "medium", "high", "xhigh", "max"],
  })),
  prepare: (req) => ({
    // Safe mode leaves out hooks, plugins, MCP servers and CLAUDE.md, but keeps every way to sign in. `--bare` does not.
    args: [
      "--print", "--safe-mode", "--tools", "", "--no-session-persistence", "--output-format", "json",
      "--model", req.modelId, ...(req.effort ? ["--effort", req.effort] : []),
      "--system-prompt", systemOf(req) || "Answer the request.",
    ],
    input: promptOf(req),
  }),
  read({ stdout, stderr }) {
    const r = parse(stdout.trim())
    if (r.type !== "result") throw new Failed(stdout + stderr)
    if (r.is_error || r.subtype !== "success") throw new Failed(string(r.result), count(r.api_error_status) || undefined)
    const u = object(r.usage)
    return {
      text: string(r.result),
      stop: r.stop_reason === "refusal" ? "refusal" : r.stop_reason === "max_tokens" ? "max_tokens" : "end",
      usage: {
        inputTokens: count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens),
        outputTokens: count(u.output_tokens),
        cachedInputTokens: count(u.cache_read_input_tokens),
      },
    }
  },
}

/** For one run, over the person's own settings. Searching the web is the one tool that has no such rule. */
const AGY_SETTINGS = JSON.stringify({
  allowNonWorkspaceAccess: false,
  permissions: { allow: [], deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] },
})
const agyResult = (stdout: string) => object(lines(stdout).findLast((e) => e.event === "result")?.result)

const agy: Program = {
  signIn: "agy",
  signedIn: { args: ["models"], ok: (ran) => agyModels(ran.stdout).length > 0 },
  models: { args: ["models"], read: agyModels },
  prepare: (req) => ({
    // Without a server of its own it may join one that is already running, with other settings.
    args: [
      "--no-server", "--sandbox", "--settings", AGY_SETTINGS, "--disable-slash-commands", "--model", req.modelId,
      "--input-format", "stream-json", "--output-format", "stream-json", "--print", "",
    ],
    input: `${JSON.stringify({ event: "user", message: { content: [systemOf(req), promptOf(req)].filter(Boolean).join("\n\n") } })}\n`,
  }),
  read({ stdout, stderr }) {
    const r = agyResult(stdout)
    if (r.status !== "SUCCESS") throw new Failed(string(r.error) || stderr)
    const u = object(r.usage)
    // Here, unlike with the others, cached tokens are not part of the input tokens.
    return {
      text: string(r.response), stop: "end",
      usage: { inputTokens: count(u.input_tokens) + count(u.cache_read_tokens), outputTokens: count(u.output_tokens), cachedInputTokens: count(u.cache_read_tokens) },
    }
  },
  cleanUp(stdout) {
    const id = string(agyResult(stdout).conversation_id)
    // Without an id the command would mean every conversation.
    return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? ["conversations", "clean", "--yes", id] : undefined
  },
}

/** `gemini-4-neon-high<tab>Gemini Neon (High)`. The effort is part of the model. */
function agyModels(stdout: string): Listed[] {
  return stdout.split("\n").flatMap((l) => {
    const m = /^([\w.-]+)\t(.+)$/.exec(l.trim())
    return m ? [{ id: m[1]!, name: m[2]!.trim() }] : []
  })
}

const CODEX_DEFAULT = "default"

/** Written from the documentation. Not yet tried with a real Codex. */
const codex: Program = {
  signIn: "codex login",
  signedIn: { args: ["login", "status"], ok: (ran) => ran.code === 0 },
  models: {
    args: ["debug", "models"],
    read: (stdout) => [
      { id: CODEX_DEFAULT, name: "Codex default" },
      ...(Array.isArray(parse(stdout).models) ? (parse(stdout).models as unknown[]) : []).map(object).flatMap((m): Listed[] =>
        !string(m.slug) || m.visibility === "hide"
          ? []
          : [{
              id: m.slug, name: string(m.display_name) || m.slug,
              contextWindow: count(m.context_window) || null,
              efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []).map((l: unknown) => string(object(l).effort)).filter(Boolean),
              defaultEffort: string(m.default_reasoning_level) || null,
            }],
      ),
    ],
  },
  prepare: (req) => {
    // A JSON string is also a TOML string.
    const config = Object.entries({
      developer_instructions: systemOf(req) || undefined,
      model_reasoning_effort: req.effort,
      web_search: "disabled",
      "features.shell_tool": false,
      "features.hooks": false,
      project_doc_max_bytes: 0,
    }).flatMap(([key, value]) => (value === undefined ? [] : ["--config", `${key}=${JSON.stringify(value)}`]))
    return {
      args: [
        "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only",
        ...(req.modelId === CODEX_DEFAULT ? [] : ["--model", req.modelId]), ...config, "-",
      ],
      input: promptOf(req),
    }
  },
  read({ stdout, stderr }) {
    const events = lines(stdout)
    const turn = events.findLast((e) => e.type === "turn.completed")
    const text = string(events.findLast((e) => e.type === "item.completed" && object(e.item).type === "agent_message")?.item.text)
    if (!turn || !text) {
      const failed = events.findLast((e) => e.type === "turn.failed" || e.type === "error")
      throw new Failed(string(object(failed?.error).message) || string(failed?.message) || stderr)
    }
    const u = object(turn.usage)
    return { text, stop: "end", usage: { inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens), cachedInputTokens: count(u.cached_input_tokens) } }
  },
}

const PROGRAMS: Record<CliTool, Program> = { claude, agy, codex }

function explain({ said, status }: Failed, name: string, signIn: string): AppError {
  const is = (code: number, words: RegExp) => status === code || (status === undefined && words.test(said))
  if (is(429, /rate.?limit|usage limit|hit your .*limit|quota|resource.?exhausted|too many requests/i))
    return new AppError("llm_rate_limit", `${name} has reached a usage limit of your account. Try again later.`, { retryAfterMs: PLAN_LIMIT_MS })
  if (/too long|too large|context.?(window|length)/i.test(said)) return new AppError("llm_context_too_long", `This is too long for the model in ${name}.`)
  if (is(404, /model .*(not (exist|found|recognized|supported|available))|invalid model/i)) return new AppError("llm_model_not_found", `${name} does not offer that model.`)
  if (is(401, /not (logged|signed) in|log ?in|sign ?in|unauthori[sz]ed|authenticat/i) || status === 403)
    return new AppError("llm_auth", `${name} is signed out, or its account may not do this. Run \`${signIn}\` in a terminal.`)
  return new AppError("llm_unavailable", `${name} could not finish. Run \`${signIn}\` in a terminal to see whether it works.`)
}

export interface CliOptions {
  tool: CliTool
  name: string
  connectionId: string
  tools: Pick<ToolRunner, "resolve" | "run">
  logger: Logger
  heartbeatMs?: number
}

export function createCli({ tool, name, connectionId, tools, logger, heartbeatMs = HEARTBEAT_MS }: CliOptions) {
  const program = PROGRAMS[tool]
  const missing = () => new AppError("tool_missing", `${name} was not found. Install it, or set the path of \`${tool}\` in Settings, under General.`, { tool })

  async function run(args: string[], opts: { input?: string; signal?: AbortSignal; timeoutMs: number }): Promise<Ran> {
    if (!(await tools.resolve(tool))) throw missing()
    const cwd = await mkdtemp(join(tmpdir(), "meatfirewall-brief-"))
    try {
      // Tells our own capture hook to look away.
      return await tools.run(tool, args, { ...opts, cwd, env: { MEATFIREWALL_REVIEW: "1" }, anyExit: true })
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function answer(req: LlmRequest, signal?: AbortSignal): Promise<Answer> {
    const { args, input } = program.prepare(req)
    const ran = await run(args, { input, signal, timeoutMs: RUN_LIMIT_MS })
    const leftover = program.cleanUp?.(ran.stdout)
    if (leftover) void run(leftover, { timeoutMs: 30_000 }).catch(() => logger.warn("a brief's conversation was not deleted", { connectionId }))
    try {
      return program.read(ran)
    } catch (err) {
      const error = err instanceof Failed ? explain(err, name, program.signIn) : new AppError("llm_unavailable", `${name} sent a reply that could not be read.`)
      logger.warn("cli request failed", { connectionId, modelId: req.modelId, code: error.code, exitCode: ran.code ?? null })
      throw error
    }
  }

  return {
    async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
      const { models } = program
      let listed: Listed[]
      if (Array.isArray(models)) {
        if (!(await tools.resolve(tool))) throw missing()
        listed = models
      } else {
        listed = models.read((await run(models.args, { signal, timeoutMs: 20_000 })).stdout)
        if (!listed.length) throw explain(new Failed("not signed in"), name, program.signIn)
      }
      return listed.map((m) => ({ connectionId, contextWindow: null, maxOutput: null, efforts: [], defaultEffort: null, tools: false, ...m }))
    },

    async check(signal?: AbortSignal): Promise<void> {
      const { args, ok } = program.signedIn
      if (!ok(await run(args, { signal, timeoutMs: 20_000 }))) throw explain(new Failed("not signed in"), name, program.signIn)
    },

    /** The whole answer at once: nobody watches a brief being written. */
    async *stream(req: LlmRequest, signal?: AbortSignal): AsyncGenerator<LlmEvent> {
      const stopped = new AbortController()
      const pending = answer(req, signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal)
      pending.catch(() => {})
      try {
        for (;;) {
          const tick = new AbortController()
          const got = await Promise.race([pending, sleep(heartbeatMs, tick.signal).catch(() => undefined)]).finally(() => tick.abort())
          if (!got) {
            yield HEARTBEAT
            continue
          }
          if (got.text) yield { type: "text", delta: got.text }
          yield { type: "done", stop: got.stop, usage: got.usage, assistant: assistant([{ type: "text", text: got.text }]) }
          return
        }
      } finally {
        // Also when whoever asked has stopped listening.
        stopped.abort()
      }
    },
  }
}
