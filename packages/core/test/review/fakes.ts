import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  AppError,
  defaultSettings,
  type Brief,
  type ChatMessage,
  type Connection,
  type EventName,
  type FileState,
  type LlmEvent,
  type LlmRequest,
  type ModelInfo,
  type PRDetails,
  type PRFile,
  type PRRecord,
  type Settings,
} from "@meatfirewall/shared"
import type { DiffTools, GitHub, Llm, Store, ToolRunner } from "../../src/ports.ts"
import { createReviewRuntime } from "../../src/review/index.ts"
import type { ReviewDeps } from "../../src/review/types.ts"

process.env.MEATFIREWALL_HOME = mkdtempSync(path.join(tmpdir(), "mf-1e-"))

export const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }

export const hunk = (from: number, ...lines: string[]) => [`@@ -${from},3 +${from},3 @@`, ...lines].join("\n")
export const diffText = (file: string, ...hunks: string[]) => [`--- a/${file}`, `+++ b/${file}`, ...hunks].join("\n")

export function prFile(name: string, over: Partial<PRFile> = {}): PRFile {
  return { path: name, status: "modified", additions: 1, deletions: 1, patch: hunk(1, " keep", "-old", "+new"), ...over }
}

export const fakeDiffTools: DiffTools = {
  fileDiff: (f, diffs) => diffs[f.path] ?? (f.patch ? diffText(f.path, f.patch) : undefined),
  diffHash: (f, diff) =>
    createHash("sha1")
      .update(`${diff ?? ""}|${f.status}|${f.previousPath ?? ""}`)
      .digest("hex")
      .slice(0, 16),
  // One chunk per hunk.
  chunkDiff(diff) {
    const lines = diff.split("\n")
    const starts = lines.flatMap((l, i) => (l.startsWith("@@") ? [i] : []))
    return {
      preambleEnd: starts[0] ?? lines.length,
      chunks: starts.map((s, index) => {
        const e = starts[index + 1] ?? lines.length
        const body = lines.slice(s + 1, e)
        return {
          index,
          ranges: [[s, e]] as [number, number][],
          startLine: s,
          endLine: e,
          header: lines[s]!,
          oldStart: 1,
          newStart: 1,
          additions: body.filter((l) => l.startsWith("+")).length,
          deletions: body.filter((l) => l.startsWith("-")).length,
        }
      }),
    }
  },
  chunkText: (diff, preambleEnd, chunk) => {
    const lines = diff.split("\n")
    return [...lines.slice(0, preambleEnd), ...chunk.ranges.flatMap(([s, e]) => lines.slice(s, e))].join("\n")
  },
  changedLines: (diff) => diff.split("\n").filter((l) => /^[+-](?![+-])/.test(l)),
  buildDigest: (t) => t.map((s) => `${s.ref.sessionId}: ${s.messages.map((m) => m.text).join(" ")}`).join("\n"),
  renderFileHistory: (p, links) => `history of ${p}: ${links.map((l) => l.sessionId).join(",") || "no session edited it"}`,
}

export class MemoryStore {
  prs = new Map<string, PRRecord>()
  briefs = new Map<string, Brief>()
  messages = new Map<string, ChatMessage>()
  models: ModelInfo[] = []
  settings: Settings = { ...defaultSettings(), reviewerModel: { connectionId: "c", modelId: "m" } }
  listPRs = () => [...this.prs.values()]
  getPR = (id: string) => this.prs.get(id)
  putPR = (pr: PRRecord) => void this.prs.set(pr.id, pr)
  updatePR(id: string, fn: (p: PRRecord) => PRRecord) {
    const pr = this.prs.get(id)
    if (pr) this.prs.set(id, fn(pr))
    return this.prs.get(id)
  }
  private key = (pr: string, p: string, chunk = "") => `${pr}\0${p}\0${chunk}`
  private need(pr: string) {
    if (!this.prs.has(pr)) throw new AppError("not_found", "gone")
  }
  getBrief = (pr: string, p: string, chunk?: string) => this.briefs.get(this.key(pr, p, chunk))
  listBriefs = (pr: string) => [...this.briefs].filter(([k]) => k.startsWith(`${pr}\0`) && k.endsWith("\0")).map(([, b]) => b)
  putBrief = (pr: string, b: Brief, chunk?: string) => {
    this.need(pr)
    this.briefs.set(this.key(pr, b.path, chunk), structuredClone(b))
  }
  deleteBriefsExcept(pr: string, paths: string[]) {
    for (const k of this.briefs.keys()) if (k.startsWith(`${pr}\0`) && !paths.includes(k.split("\0")[1]!)) this.briefs.delete(k)
  }
  states: FileState[] = []
  listFileStates = (_pr: string) => this.states
  getRemoteContext = (_pr: string): { url: string; author: string; updatedAt: string; context: unknown } | undefined => undefined
  listMessages = (pr: string, p?: string) =>
    [...this.messages.values()].filter((m) => m.prId === pr && (p === undefined || m.path === p)).map((m) => ({ ...m }))
  putMessage = (m: ChatMessage) => {
    this.need(m.prId)
    this.messages.set(m.id, structuredClone(m))
  }
  getSettings = () => this.settings
  cache = new Map<string, { at: number; data: unknown }>()
  getCache = (pr: string, kind: string) => this.cache.get(`${pr}\0${kind}`)
  putCache = (pr: string, kind: string, data: unknown) => void this.cache.set(`${pr}\0${kind}`, { at: 0, data: structuredClone(data) })
  getModels = (connectionId: string) => (this.models.length && connectionId === "c" ? { at: 0, models: this.models } : undefined)
}

export type Script = (req: LlmRequest, signal: AbortSignal) => AsyncIterable<LlmEvent>

export async function* say(text: string, stop: "end" | "max_tokens" | "tool_use" | "refusal" = "end"): AsyncGenerator<LlmEvent> {
  if (text) yield { type: "text", delta: text }
  yield { type: "done", stop, usage, assistant: { role: "assistant", content: [{ type: "text", text }] } }
}

export async function* callTool(id: string, name: string, input: unknown): AsyncGenerator<LlmEvent> {
  yield { type: "tool_call", id, name, input }
  yield { type: "done", stop: "tool_use", usage, assistant: { role: "assistant", content: [{ type: "tool_call", id, name, input }] } }
}

/** A stream that fails before producing anything. */
export async function* failWith(error: AppError): AsyncGenerator<LlmEvent> {
  throw error
}

export function gate() {
  let open!: () => void
  const wait = new Promise<void>((r) => (open = r))
  return { open, wait }
}

export const reply = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    severity: 2,
    title: "Change a value",
    what: "What.",
    why: "Why.",
    intent: "matches",
    concerns: [],
    sessions: [],
    steps: [],
    chunkTitles: [],
    ...over,
  })

export const promptOf = (req: LlmRequest): string =>
  req.messages
    .flatMap((m) => m.content)
    .map((c) => (c.type === "text" ? c.text : c.type === "tool_result" ? c.content : ""))
    .join("\n")

export const systemOf = (req: LlmRequest): string => req.system.map((s) => s.text).join("\n")
/** Everything a request puts in front of the model, to check it against a context window. */
export const sizeOf = (req: LlmRequest): number =>
  systemOf(req).length +
  req.messages
    .flatMap((m) => m.content)
    .reduce((n, c) => n + (c.type === "text" ? c.text.length : c.type === "tool_result" ? c.content.length : 0), 0)

/** The cacheable context blocks that lead the first user message. */
export const contextOf = (req: LlmRequest, i: number): string => {
  const block = req.messages[0]!.content[i]
  return block?.type === "text" ? block.text : ""
}

export const fileInPrompt = (req: LlmRequest): string => /kind="file name">\n([^\s]+)/.exec(promptOf(req))?.[1] ?? ""

export const noGit: ToolRunner = {
  resolve: async () => undefined,
  reset: () => {},
  run: async () => Promise.reject(new AppError("tool_missing", "no git")),
}

export function harness(opts: { files?: PRFile[]; script?: Script; directory?: string; deps?: Partial<ReviewDeps> } = {}) {
  const store = new MemoryStore()
  const pr: PRRecord = {
    id: "o-r-1",
    url: "https://github.com/o/r/pull/1",
    owner: "o",
    repo: "r",
    number: 1,
    agent: "claude-code",
    sessions: [],
    directory: opts.directory,
    createdAt: 0,
    updatedAt: 0,
  }
  store.prs.set(pr.id, pr)

  const gh = {
    head: "a".repeat(40),
    files: opts.files ?? [prFile("a.ts")],
    diffs: {} as Record<string, string>,
    body: "A description",
    at: {} as Record<string, string>,
  }
  const details = (): PRDetails => ({
    title: "T",
    body: gh.body,
    state: "OPEN",
    headRef: "f",
    baseRef: "main",
    headSha: gh.head,
    baseSha: "b".repeat(40),
    author: "x",
    additions: 1,
    deletions: 1,
    changedFiles: gh.files.length,
  })
  const github = {
    details: async () => ({ data: details(), stale: false }),
    files: async () => ({ data: gh.files, stale: false }),
    diffs: async () => ({ data: gh.diffs, stale: false }),
    readFileAt: async (_pr: unknown, _sha: string, p: string) => gh.at[p],
  } as unknown as GitHub

  const calls: LlmRequest[] = []
  const llmState = {
    script: opts.script ?? ((() => say(reply())) as Script),
    maxParallel: undefined as number | undefined,
    baseUrl: "http://host.test/v1",
  }
  const llm: Llm = {
    client(connectionId) {
      if (connectionId !== "c") throw new AppError("no_model", "That connection is gone.")
      return {
        connection: { id: "c", maxParallel: llmState.maxParallel, baseUrl: llmState.baseUrl } as Connection,
        listModels: async () => [],
        test: async () => ({ ok: true, latencyMs: 1 }),
        stream(req, signal) {
          calls.push(structuredClone(req))
          return llmState.script(req, signal!)
        },
      }
    },
    limit: (_id, fn) => fn(),
    setSecret: () => {},
  }

  const events: { event: EventName; payload: any }[] = []
  const sleeps: number[] = []
  let time = 1000
  const remoteBriefs = new Map<string, Brief>()
  const deps: ReviewDeps = {
    store: store as unknown as Store,
    github,
    sessions: {
      transcripts: async () => [
        {
          ref: { agent: "claude-code", sessionId: "sess1234abcd", recordedAt: 0 },
          messages: [{ role: "user", text: "please change the value" }],
        },
      ],
      fileMap: async () => ({ byFile: {}, sessionHits: {} }),
      discover: async () => ({ sessions: [], candidates: 0 }),
    },
    llm,
    diff: fakeDiffTools,
    tools: noGit,
    remoteContext: {
      brief: (_id, p, hash) => (remoteBriefs.get(p)?.diffHash === hash ? remoteBriefs.get(p) : undefined),
      fileHistory: () => undefined,
      forReviewer: () => undefined,
      digest: () => undefined,
      asks: () => undefined,
    },
    events: { emit: (event, payload) => void events.push({ event, payload }) },
    clock: { now: () => time++ },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    sleep: async (ms) => void sleeps.push(ms),
    ...opts.deps,
  }
  const runtime = createReviewRuntime(deps)
  const { service } = runtime
  const of = <T = any>(name: EventName): T[] => events.filter((e) => e.event === name).map((e) => e.payload as T)
  return { service, runtime, deps, store, gh, pr, calls, events, of, sleeps, llm: llmState, remoteBriefs, prId: pr.id }
}

export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 2))
  }
  throw new Error("condition never became true")
}
