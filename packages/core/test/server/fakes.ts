/** In-memory fakes of the ports, for tests of the RPC layer. */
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
  type LineComment,
  type LlmClient,
  type LlmTestResult,
  type ModelInfo,
  type HostThread,
  type PRDetails,
  type PRFile,
  type PRRecord,
  type SessionRef,
  type Settings,
} from "@meatfirewall/shared"
import type {
  DiffTools,
  FileMap,
  GitHub,
  Llm,
  PRSearch,
  RemoteContextRow,
  SessionTranscript,
  Sessions,
  Store,
  ToolRunner,
} from "../../src/ports.ts"
import { createDispatcher } from "../../src/server/dispatch.ts"
import { CoreEventBus } from "../../src/server/events.ts"
import { createHandlers, type ServerDeps } from "../../src/server/handlers.ts"
import type { CaptureService, PublishService, ReviewService } from "../../src/server/services.ts"

process.env.MEATFIREWALL_HOME ||= mkdtempSync(path.join(tmpdir(), "mf-server-"))

export function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)))
  return { promise, resolve, reject }
}

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v))

export class FakeStore implements Store {
  prs = new Map<string, PRRecord>()
  states = new Map<string, Map<string, FileState>>()
  briefs = new Map<string, Brief[]>()
  remote = new Map<string, RemoteContextRow>()
  connections = new Map<string, Connection>()
  models = new Map<string, { at: number; models: ModelInfo[] }>()
  settings: Settings = defaultSettings()
  constructor(private now: () => number = () => 1000) {}
  listPRs() {
    return clone([...this.prs.values()])
  }
  getPR(id: string) {
    return clone(this.prs.get(id))
  }
  putPR(pr: PRRecord) {
    this.prs.set(pr.id, clone(pr))
  }
  updatePR(id: string, fn: (pr: PRRecord) => PRRecord) {
    const pr = this.getPR(id)
    if (!pr) return undefined
    this.putPR(fn(pr))
    return this.getPR(id)
  }
  deletePR(id: string) {
    this.prs.delete(id)
    this.states.delete(id)
    this.briefs.delete(id)
    this.remote.delete(id)
  }
  recordSession() {}
  listSessions() {
    return []
  }
  listFileStates(prId: string) {
    return clone([...(this.states.get(prId)?.values() ?? [])])
  }
  updateFileState(prId: string, p: string, fn: (s: FileState) => FileState) {
    const map = this.states.get(prId) ?? new Map<string, FileState>()
    this.states.set(prId, map)
    map.set(p, clone(fn(clone(map.get(p)) ?? { path: p, reviewed: false })))
    return clone(map.get(p)!)
  }
  getBrief(prId: string, p: string) {
    return this.listBriefs(prId).find((b) => b.path === p)
  }
  listBriefs(prId: string) {
    return clone(this.briefs.get(prId) ?? [])
  }
  putBrief(prId: string, brief: Brief) {
    this.briefs.set(prId, [...this.listBriefs(prId).filter((b) => b.path !== brief.path), brief])
  }
  deleteBriefsExcept() {}
  getRemoteContext(prId: string) {
    return this.remote.get(prId)
  }
  putRemoteContext(prId: string, row: RemoteContextRow | null) {
    row ? this.remote.set(prId, row) : this.remote.delete(prId)
  }
  listMessages(): ChatMessage[] {
    return []
  }
  putMessage() {}
  lineComments: LineComment[] = []
  listLineComments(prId: string) {
    return clone(this.lineComments.filter((c) => c.prId === prId))
  }
  putLineComment(c: LineComment) {
    this.lineComments = [...this.lineComments.filter((x) => x.id !== c.id), clone(c)]
  }
  deleteLineComment(prId: string, id: string) {
    this.lineComments = this.lineComments.filter((c) => c.prId !== prId || c.id !== id)
  }
  getCache() {
    return undefined
  }
  putCache() {}
  getTouches() {
    return undefined
  }
  putTouches() {}
  listConnections() {
    return clone([...this.connections.values()])
  }
  putConnection(c: Connection) {
    this.connections.set(c.id, clone(c))
  }
  deleteConnection(id: string) {
    this.connections.delete(id)
  }
  getModels(id: string) {
    return clone(this.models.get(id))
  }
  putModels(id: string, models: ModelInfo[]) {
    this.models.set(id, { at: this.now(), models: clone(models) })
  }
  getSettings() {
    return clone(this.settings)
  }
  updateSettings(patch: Partial<Settings>) {
    this.settings = { ...this.settings, ...clone(patch) }
    return this.getSettings()
  }
  getPublishState() {
    return undefined
  }
  setPublishState() {}
  peerRepos: any[] = []
  listPeerRepos() {
    return clone(this.peerRepos)
  }
  putPeerComments(owner: string, repo: string, comments: any[] | null, host?: string) {
    const others = this.peerRepos.filter((r) => r.repo !== repo || r.host !== host)
    this.peerRepos = [...others, ...(comments ? [{ owner, repo, at: 1, comments, ...(host ? { host } : {}) }] : [])]
  }
  cacheBytes() {
    return 0
  }
  clearCaches() {}
  saveImport() {}
  lastImport() {
    return undefined
  }
  close() {}
}

export const file = (p: string, extra: Partial<PRFile> = {}): PRFile => ({
  path: p,
  status: "modified",
  additions: 3,
  deletions: 1,
  patch: `@@ -1 +1 @@\n-a\n+${p}`,
  ...extra,
})
export const diffOf = (p: string, body = "+x") => `diff --git a/${p} b/${p}\n@@ -1 +1 @@\n${body}`

export class FakeGitHub implements GitHub {
  login: string | undefined = "rey"
  info: PRDetails = {
    title: "A change",
    body: "",
    state: "OPEN",
    headRef: "f",
    baseRef: "main",
    headSha: "h1",
    baseSha: "b1",
    author: "bot",
    additions: 4,
    deletions: 1,
    changedFiles: 2,
  }
  list: PRFile[] = [file("a.ts"), file("b.ts")]
  diff: Record<string, string> = { "a.ts": diffOf("a.ts"), "b.ts": diffOf("b.ts") }
  stale = false
  fail: Partial<Record<"details" | "files" | "diffs" | "viewer", AppError | Error>> = {}
  gate: Partial<Record<"details" | "files" | "diffs", Promise<void>>> = {}
  calls: { kind: string; force: boolean }[] = []
  private inflight = new Map<string, Promise<unknown>>()
  private share<T>(pr: { id?: string } | unknown, kind: "details" | "files" | "diffs", force: boolean, fn: () => Promise<T>): Promise<T> {
    const id = (pr as { id?: string } | undefined)?.id ?? ""
    const key = `${kind}:${id}`
    const forced = this.inflight.get(`${key}:force`) as Promise<T> | undefined
    if (forced) return forced
    const slot = force ? `${key}:force` : key
    const existing = this.inflight.get(slot) as Promise<T> | undefined
    if (existing) return existing
    const p = fn().finally(() => {
      if (this.inflight.get(slot) === p) this.inflight.delete(slot)
    })
    this.inflight.set(slot, p)
    return p
  }
  private async answer<T>(kind: "details" | "files" | "diffs", data: T, opts?: { force?: boolean }) {
    this.calls.push({ kind, force: opts?.force ?? false })
    await this.gate[kind]
    if (this.fail[kind]) throw this.fail[kind]
    return { data: clone(data), stale: this.stale }
  }
  count(kind: string) {
    return this.calls.filter((c) => c.kind === kind).length
  }
  async viewer(opts?: { force?: boolean }) {
    this.calls.push({ kind: "viewer", force: opts?.force ?? false })
    if (this.fail.viewer) throw this.fail.viewer
    return this.login
  }
  details(pr: unknown, opts?: { force?: boolean }) {
    return this.share(pr, "details", opts?.force === true, () => this.answer("details", this.info, opts))
  }
  files(pr: unknown, opts?: { force?: boolean }) {
    return this.share(pr, "files", opts?.force === true, () => this.answer("files", this.list, opts))
  }
  diffs(pr: unknown, opts?: { force?: boolean }) {
    return this.share(pr, "diffs", opts?.force === true, () => this.answer("diffs", this.diff, opts))
  }
  async headSha() {
    return this.info.headSha
  }
  async commits() {
    return []
  }
  async readFileAt() {
    return undefined
  }
  async blame(_pr: unknown, commit: string, path: string) {
    return [{ start: 1, end: 1, sha: commit, url: "", title: path, author: "ann", at: 0 }]
  }
  async mergeBase(_pr: unknown, base: string) {
    return `base of ${base}`
  }
  async comments() {
    return []
  }
  threadList: HostThread[] = []
  async threads(_pr?: unknown, opts?: { force?: boolean }) {
    this.calls.push({ kind: "threads", force: opts?.force ?? false })
    return { data: clone(this.threadList), stale: this.stale }
  }
  createComment(): never {
    throw new Error("no writes to GitHub from the server")
  }
  updateComment(): never {
    throw new Error("no writes to GitHub from the server")
  }
  async minimizeComment() {}
  async submitReview() {}
}

export const fakePRSearch: PRSearch = {
  reviewComments: async () => [],
  find: async () => ({ prs: [], more: false }),
  mine: async () => ({ prs: [], complete: ["github.com"] }),
}

/** One chunk per ten diff lines. */
export const fakeDiffTools: DiffTools = {
  fileDiff: (f, diffs) => diffs[f.path] ?? (f.patch ? `patch\n${f.patch}` : undefined),
  diffHash: (f, d) =>
    createHash("sha1")
      .update(`${d ?? f.sha ?? ""}|${f.status}|${f.previousPath ?? ""}`)
      .digest("hex")
      .slice(0, 16),
  chunkDiff: (d) => ({
    preambleEnd: 0,
    chunks: Array.from({ length: Math.ceil(d.split("\n").length / 10) }, (_, index) => ({
      index,
      ranges: [[index * 10, index * 10 + 10]] as [number, number][],
      startLine: index * 10,
      endLine: index * 10 + 10,
      header: "@@",
      oldStart: 1,
      newStart: 1,
      additions: 10,
      deletions: 0,
    })),
  }),
  chunkText: () => "",
  changedLines: () => [],
  buildDigest: () => "",
  renderFileHistory: () => "",
}

export class FakeSessions implements Sessions {
  map: FileMap = { byFile: {}, sessionHits: {} }
  messages: SessionTranscript[] = []
  found: SessionRef[] = []
  directory: string | undefined
  fail = false
  discoverCalls = 0
  gate: Promise<void> | undefined
  async transcripts() {
    if (this.fail) throw new Error("secret transcript text")
    return this.messages
  }
  async fileMap() {
    if (this.fail) throw new Error("secret transcript text")
    return this.map
  }
  async discover() {
    this.discoverCalls++
    await this.gate
    if (this.fail) throw new Error("boom")
    return { sessions: this.found, directory: this.directory, candidates: this.found.length }
  }
}

export class FakeLlm implements Llm {
  secrets = new Map<string, string>()
  models: Record<string, string[] | Error> = {}
  listCalls: string[] = []
  gate: Promise<void> | undefined
  testResult: LlmTestResult = { ok: true, latencyMs: 12, model: "m" }
  client(connectionId: string): LlmClient {
    return {
      connection: undefined as never,
      listModels: async () => {
        this.listCalls.push(connectionId)
        const models = this.models[connectionId] ?? []
        await this.gate
        if (models instanceof Error) throw models
        return models.map((id) => ({
          connectionId,
          id,
          name: id,
          contextWindow: null,
          maxOutput: null,
          efforts: [],
          defaultEffort: null,
          tools: null,
        }))
      },
      stream: () => {
        throw new Error("unused")
      },
      test: async () => this.testResult,
    }
  }
  limit<T>(_: string, fn: () => Promise<T>) {
    return fn()
  }
  setSecret(id: string, secret: string | null) {
    secret === null ? this.secrets.delete(id) : this.secrets.set(id, secret)
  }
}

export class FakeTools implements ToolRunner {
  paths: Partial<Record<string, string>> = { gh: "/bin/gh", git: "/bin/git" }
  runs = 0
  resets = 0
  reset() {
    this.resets++
  }
  async resolve(tool: string) {
    return this.paths[tool]
  }
  async run(tool: string) {
    this.runs++
    return { stdout: `${tool} version 2.4.1 (today)\n`, stderr: "" }
  }
}

export function setup(overrides: Partial<ServerDeps> = {}) {
  let now = 1000
  const clock = { now: () => now, advance: (ms: number) => void (now += ms) }
  const logs: string[] = []
  const log = (msg: string, data?: Record<string, unknown>) => void logs.push(`${msg} ${JSON.stringify(data ?? {})}`)
  const logger = { info: log, warn: log, error: log }
  const store = new FakeStore(clock.now)
  const github = new FakeGitHub()
  const sessions = new FakeSessions()
  const llm = new FakeLlm()
  const tools = new FakeTools()
  const events = new CoreEventBus(logger, 0)
  const emitted: { event: EventName; payload: any }[] = []
  events.subscribe((event, payload) => void emitted.push({ event, payload }))
  const serviceCalls: string[] = []
  const service = <T>(answers: Partial<Record<string, unknown>>) =>
    new Proxy(
      {},
      {
        get: (_, name: string) => async (input: unknown) => (serviceCalls.push(`${name} ${JSON.stringify(input) ?? ""}`), answers[name]),
      },
    ) as T
  const agent = { agent: "opencode" as const, detected: true, installed: "yes" as const, configPath: null, lastEventAt: null, error: null }
  let shutdowns = 0
  const deps: ServerDeps = {
    store,
    github,
    prSearch: fakePRSearch,
    sessions,
    llm,
    tools,
    events,
    clock,
    logger,
    diff: fakeDiffTools,
    remoteContext: {
      brief: () => undefined,
      fileHistory: () => undefined,
      forReviewer: () => undefined,
      digest: () => undefined,
      asks: () => undefined,
    },
    reviews: service<ReviewService>({
      getBriefs: { status: "idle", done: 0, total: 0, error: null, briefs: [], order: [] },
      listMessages: { messages: [] },
    }),
    publish: service<PublishService>({}),
    capture: service<CaptureService>({ status: [agent], install: agent, testCapture: { received: true } }),
    version: "9.9.9",
    home: process.env.MEATFIREWALL_HOME!,
    shutdown: () => void shutdowns++,
    ...overrides,
  }
  const core = createHandlers(deps)
  const dispatch = createDispatcher({ handlers: core.handlers, hostHandlers: core.hostHandlers, logger })
  const call = <T = any>(method: string, params: unknown = {}) => dispatch(method, params) as Promise<T>
  const addPR = (id = "o-r-1", extra: Partial<PRRecord> = {}) =>
    store.putPR({
      id,
      url: "https://github.com/o/r/pull/1",
      owner: "o",
      repo: "r",
      number: 1,
      agent: "manual",
      sessions: [],
      discoveredAt: 1,
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    })
  return {
    ...core,
    deps,
    clock,
    logs,
    store,
    github,
    sessions,
    llm,
    tools,
    events,
    emitted,
    call,
    dispatch,
    addPR,
    serviceCalls,
    shutdowns: () => shutdowns,
  }
}
