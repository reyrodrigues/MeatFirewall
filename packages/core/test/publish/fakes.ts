import { createHash } from "node:crypto"
import {
  AppError,
  defaultSettings,
  type Brief,
  type ChatMessage,
  type FileState,
  type FileTouch,
  type HostThread,
  type LineComment,
  type PRDetails,
  type PRFile,
  type PRRecord,
  type Settings,
} from "@meatfirewall/shared"
import type { DiffTools, GitHub, IssueComment, RemoteContextRow, Sessions } from "../../src/ports.ts"
import { createPublishService, createRemoteContext, type PublishDeps } from "../../src/publish/index.ts"

export const HEAD = "a".repeat(40)
export const HOME = "/Users/zzauthor"

export const diffTools: PublishDeps["diff"] = {
  fileDiff: (f, diffs) => diffs[f.path] ?? f.patch,
  /** The same as the plugin's diffHashFor; 1C owns the real one. */
  diffHash: (f, diff) =>
    createHash("sha1")
      .update(`${diff ?? ""}|${f.status}|${f.previousPath ?? ""}`)
      .digest("hex")
      .slice(0, 16),
  chunkDiff: (diff) => {
    const n = diff.split("\n").length
    const chunk = {
      index: 0,
      ranges: [[0, n] as [number, number]],
      startLine: 0,
      endLine: n,
      header: "",
      oldStart: 1,
      newStart: 1,
      additions: 0,
      deletions: 0,
    }
    return { preambleEnd: 0, chunks: [chunk] }
  },
}
export const _types: Pick<DiffTools, "diffHash"> = diffTools

export const diffOf = (path: string, ...lines: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", ...lines].join("\n")

export class FakeGitHub implements GitHub {
  login: string | undefined = "author"
  head = HEAD
  author = "author"
  stale = false
  staleCause: AppError | undefined
  fileList: PRFile[] = []
  diff: Record<string, string> = {}
  commentList: IssueComment[] = []
  reviews: { event: string; body: string; commitSha: string; comments?: unknown[] }[] = []
  writes: string[] = []
  submitError: unknown
  minimizeError: unknown
  /** Runs inside headSha, to move the head between two reads. */
  onHead: ((call: number) => void) | undefined
  headCalls = 0
  private nextId = 100

  private fetched<T>(data: T) {
    return { data: structuredClone(data), stale: this.stale, ...(this.staleCause ? { cause: this.staleCause } : {}) }
  }
  async viewer() {
    return this.login
  }
  async details() {
    const d: PRDetails = {
      title: "Add things",
      body: "",
      state: "OPEN",
      headRef: "feature",
      baseRef: "main",
      headSha: this.head,
      baseSha: "b".repeat(40),
      author: this.author,
      additions: 1,
      deletions: 1,
      changedFiles: this.fileList.length,
    }
    return this.fetched(d)
  }
  async files() {
    return this.fetched(this.fileList)
  }
  async diffs() {
    return this.fetched(this.diff)
  }
  async headSha() {
    this.onHead?.(++this.headCalls)
    return this.head
  }
  async commits() {
    return []
  }
  texts: Record<string, string> = {}
  reads: string[] = []
  async readFileAt(_pr: unknown, _sha: string, path: string): Promise<string | undefined> {
    this.reads.push(path)
    return this.texts[path]
  }
  async blame(_pr: unknown, commit: string, path: string) {
    return [{ start: 1, end: 1, sha: commit, url: "", title: path, author: "ann", at: 0 }]
  }
  async mergeBase(_pr: unknown, base: string) {
    return `base of ${base}`
  }
  threadList: HostThread[] = []
  threadsError: AppError | undefined
  async threads() {
    if (this.threadsError) throw this.threadsError
    return { data: structuredClone(this.threadList), stale: false }
  }
  async comments() {
    return structuredClone(this.commentList)
  }
  addComment(author: string, body: string, updatedAt = "2026-12-01T00:00:00Z", association = "MEMBER"): IssueComment {
    const id = this.nextId++
    const c = {
      id,
      nodeId: `node${id}`,
      author,
      body,
      url: `https://github.com/acme/app/pull/7#issuecomment-${id}`,
      createdAt: updatedAt,
      updatedAt,
      association,
    }
    this.commentList.push(c)
    return c
  }
  async createComment(_: unknown, body: string) {
    this.writes.push("create")
    return this.addComment(this.login!, body)
  }
  async updateComment(_: unknown, id: number, body: string) {
    this.writes.push("update")
    const c = this.commentList.find((x) => x.id === id)!
    c.body = body
    return { ...c }
  }
  /** Puts comments on the pull request, as a review that arrived does. */
  land(comments: { path: string; side: "old" | "new"; line: number; body: string }[]) {
    for (const { body, ...at } of comments)
      this.threadList.push({
        id: `t${this.nextId++}`,
        ...at,
        resolved: false,
        outdated: false,
        comments: [{ author: this.login!, body, url: "", at: "" }],
      })
  }
  async minimizeComment() {
    this.writes.push("minimize")
    if (this.minimizeError) throw this.minimizeError
  }
  async submitReview(
    _: unknown,
    review: {
      event: string
      body: string
      commitSha: string
      comments?: { path: string; side: "old" | "new"; line: number; body: string }[]
    },
  ) {
    this.writes.push("review")
    await Bun.sleep(1)
    if (this.submitError) throw this.submitError
    this.reviews.push(review)
    this.land(review.comments ?? [])
  }
}

export class FakeStore {
  pr: PRRecord = {
    id: "acme-app-7",
    url: "https://github.com/acme/app/pull/7",
    owner: "acme",
    repo: "app",
    number: 7,
    agent: "claude-code",
    directory: `${HOME}/work/app`,
    sessions: [{ agent: "claude-code", sessionId: "11111111-2222-3333-4444-555555555555", cwd: `${HOME}/work/app`, recordedAt: 1 }],
    createdAt: 1,
    updatedAt: 1,
  }
  states = new Map<string, FileState>()
  briefs: Brief[] = []
  messages: ChatMessage[] = []
  lineComments: LineComment[] = []
  remote: RemoteContextRow | undefined
  cache = new Map<string, unknown>()
  settings: Settings = defaultSettings()
  getPR(id: string) {
    return id === this.pr.id ? structuredClone(this.pr) : undefined
  }
  updatePR(_: string, fn: (p: PRRecord) => PRRecord) {
    return (this.pr = fn(structuredClone(this.pr)))
  }
  listFileStates() {
    return [...this.states.values()]
  }
  listBriefs() {
    return this.briefs
  }
  listMessages() {
    return this.messages
  }
  listLineComments() {
    return structuredClone(this.lineComments)
  }
  putLineComment(c: LineComment) {
    this.lineComments = [...this.lineComments.filter((x) => x.id !== c.id), c]
  }
  getRemoteContext() {
    return this.remote
  }
  putRemoteContext(_: string, row: RemoteContextRow | null) {
    this.remote = row ? structuredClone(row) : undefined
  }
  getCache<T>(_: string, kind: string) {
    return this.cache.has(kind) ? { at: 0, data: structuredClone(this.cache.get(kind)) as T } : undefined
  }
  putCache(_: string, kind: string, data: unknown) {
    this.cache.set(kind, structuredClone(data))
  }
  log = new Map<string, string>()
  getPublishState(url: string, key: string) {
    return this.log.get(`${url} ${key}`)
  }
  setPublishState(url: string, key: string, value: string | undefined) {
    value === undefined ? this.log.delete(`${url} ${key}`) : this.log.set(`${url} ${key}`, value)
  }
  getSettings() {
    return this.settings
  }
}

export class World {
  github = new FakeGitHub()
  store = new FakeStore()
  touches: Record<string, Partial<FileTouch>[]> = {}
  asks: string[] = ["Please add things"]
  now = 1_000_000
  deps: PublishDeps = {
    store: this.store as unknown as PublishDeps["store"],
    github: this.github,
    diff: diffTools,
    clock: { now: () => this.now },
    machine: { home: HOME, user: "zzauthor" },
    sessions: {
      transcripts: async () => [{ ref: this.store.pr.sessions[0]!, messages: this.asks.map((text) => ({ role: "user" as const, text })) }],
      fileMap: async () => {
        const byFile = Object.fromEntries(
          Object.entries(this.touches).map(([path, t]) => [
            path,
            [
              {
                agent: "claude-code" as const,
                sessionId: this.store.pr.sessions[0]!.sessionId,
                edits: t.length,
                shellMentions: 0,
                touches: t.map((x) => ({ path, op: "edit" as const, tool: "Edit", ...x })),
              },
            ],
          ]),
        )
        return { byFile, sessionHits: { [`claude-code:${this.store.pr.sessions[0]!.sessionId}`]: Object.keys(byFile).length || 1 } }
      },
      discover: async () => ({ sessions: [], candidates: 0 }),
    } satisfies Sessions,
  }
  publish = createPublishService(this.deps)
  remote = createRemoteContext(this.deps)

  addFile(path: string, ...lines: string[]) {
    this.github.fileList.push({ path, status: "modified", additions: 1, deletions: 0 })
    this.github.diff[path] = diffOf(path, ...(lines.length ? lines : ["+hello"]))
  }
  hash(path: string) {
    return diffTools.diffHash(
      this.github.fileList.find((f) => f.path === path)!,
      this.github.diff[path],
    )
  }
  verdict(path: string, verdict: "approved" | "changes", note?: string, diffHash = this.hash(path)) {
    this.store.states.set(path, { path, reviewed: true, verdict: { verdict, at: 1, diffHash, ...(note ? { note } : {}) } })
  }
  comment(path: string, line: number, quote: string, body: string, patch: Partial<LineComment> = {}) {
    this.store.lineComments.push({
      id: `c${this.store.lineComments.length + 1}`,
      prId: "acme-app-7",
      path,
      side: "new",
      line,
      quote,
      body,
      createdAt: 1,
      updatedAt: 1,
      ...patch,
    })
  }
  brief(path: string, patch: Partial<Brief> = {}) {
    this.store.briefs.push({
      v: 2,
      path,
      lowTouch: false,
      severity: 3,
      title: "Adds a greeting",
      what: "Says hello.",
      why: "The user asked.",
      intent: "matches",
      concerns: ["no tests"],
      steps: [{ title: "Greeting", note: "Check the text", rows: [[3, 4]] }],
      sessions: ["11111111"],
      diffHash: this.hash(path),
      origin: "local",
      createdAt: 1,
      ...patch,
    })
  }
  /** One approved, briefed file on the viewer's own PR. */
  static ready(): World {
    const w = new World()
    w.addFile("src/a.ts")
    w.brief("src/a.ts")
    w.verdict("src/a.ts", "approved")
    return w
  }
  input = { prId: "acme-app-7" }
  previewInput(extra: { note?: string; keepSecrets?: string[] } = {}) {
    return { prId: "acme-app-7", ...extra }
  }
  /** submit.plan for `summary`, then exactly what it showed. */
  async planned(over: { event?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string; expectedHeadSha?: string } = {}) {
    const p = await this.publish.plan({ ...this.input, summary: over.body ?? "Looks right" })
    return {
      ...this.input,
      event: p.event === "CONTEXT" ? ("COMMENT" as const) : p.event,
      body: p.body,
      expectedHeadSha: p.headSha,
      planHash: p.planHash,
      ...(over.event ? { event: over.event } : {}),
      ...(over.expectedHeadSha ? { expectedHeadSha: over.expectedHeadSha } : {}),
    }
  }
  async previewAndPublish(extra: { note?: string; keepSecrets?: string[] } = {}) {
    const preview = await this.publish.contextPreview(this.previewInput(extra))
    const result = await this.publish.publishContext({
      ...this.previewInput(extra),
      expectedHeadSha: this.github.head,
      previewHash: preview.previewHash,
    })
    return { preview, result }
  }
}
