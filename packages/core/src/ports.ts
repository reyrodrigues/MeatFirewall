/**
 * The seams between core packages. Each package implements its own port and takes the
 * others as arguments, so all of them can be built and tested at the same time.
 * Change this file only in its own commit.
 */
import type {
  AgentKind,
  ImportReport,
  AppError,
  BlameRange,
  Brief,
  ChatMessage,
  Connection,
  DiffChunk,
  EventName,
  EventPayload,
  FileSessionLink,
  FileState,
  FileTouch,
  FoundPR,
  HostThread,
  LineComment,
  LlmClient,
  ModelInfo,
  PRDetails,
  PRFile,
  PRRecord,
  RemoteContextInfo,
  ReviewEvent,
  SessionRef,
  Settings,
  TranscriptMessage,
} from "@meatfirewall/shared"

export interface Clock {
  now(): number
}
export interface EventBus {
  emit<E extends EventName>(event: E, payload: EventPayload<E>): void
}
/** Never pass prompts, code, transcripts or keys to a logger. */
export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void
  warn(msg: string, data?: Record<string, unknown>): void
  error(msg: string, data?: Record<string, unknown>): void
}

// ------------------------------------------------------------------ 1A store/

export interface RemoteContextRow {
  url: string
  author: string
  updatedAt: string
  /** Validated ReviewContext JSON (see publish/). */ context: unknown
}

/** Synchronous, like bun:sqlite. Every write is atomic; `update*` read and write in one transaction. */
/** What has been published from here, by PR address so that it outlives removing the PR. */
export interface PublishLog {
  getPublishState(prUrl: string, key: string): string | undefined
  setPublishState(prUrl: string, key: string, value: string | undefined): void
}

/** What Settings, Data & Privacy needs of the store. */
export interface DataStore {
  /** Bytes of GitHub, touch and model caches. */
  cacheBytes(): number
  clearCaches(): void
  listPeerRepos(): { owner: string; repo: string; host?: string; at: number; comments: PeerComment[] }[]
  /** In place of what was kept. Null forgets them, and what briefs made of them. */
  putPeerComments(owner: string, repo: string, comments: PeerComment[] | null, host?: string): void
  saveImport(report: Omit<ImportReport, "at">): void
  lastImport(): ImportReport | undefined
}

export interface Store {
  listPRs(): PRRecord[]
  getPR(id: string): PRRecord | undefined
  putPR(pr: PRRecord): void
  updatePR(id: string, fn: (pr: PRRecord) => PRRecord): PRRecord | undefined
  /** Removes the PR and everything keyed by it. */
  deletePR(id: string): void

  recordSession(ref: SessionRef): void
  listSessions(opts: { since: number; cwd?: string }): SessionRef[]
  /** Latest non-discovered session timestamp for an agent, when supported by the store. */
  latestSessionByAgent?(agent: AgentKind): number | null

  listFileStates(prId: string): FileState[]
  updateFileState(prId: string, path: string, fn: (s: FileState) => FileState): FileState

  /** The file brief when chunkKey is "". */
  getBrief(prId: string, path: string, chunkKey?: string): Brief | undefined
  /** File briefs only. */
  listBriefs(prId: string): Brief[]
  putBrief(prId: string, brief: Brief, chunkKey?: string): void
  deleteBriefsExcept(prId: string, paths: string[]): void

  getRemoteContext(prId: string): RemoteContextRow | undefined
  putRemoteContext(prId: string, row: RemoteContextRow | null): void
  /** Monotonic counter bumped when a PR's remote context changes, for read-cache invalidation. */
  remoteContextVersion?(prId: string): number

  listMessages(prId: string, path?: string): ChatMessage[]
  /** Completed user messages on other files of the PR, oldest first. */
  listOtherUserMessages?(prId: string, excludePath: string): ChatMessage[]
  putMessage(msg: ChatMessage): void

  /** Oldest first. */
  listLineComments(prId: string): LineComment[]
  putLineComment(comment: LineComment): void
  deleteLineComment(prId: string, id: string): void

  getCache<T>(prId: string, kind: string): { at: number; data: T } | undefined
  putCache(prId: string, kind: string, data: unknown): void
  getTouches(ref: Pick<SessionRef, "agent" | "sessionId">): { sig: string; touches: FileTouch[] } | undefined
  putTouches(ref: Pick<SessionRef, "agent" | "sessionId">, value: { sig: string; touches: FileTouch[] }): void

  listConnections(): Connection[]
  getConnection?(id: string): Connection | undefined
  putConnection(c: Connection): void
  deleteConnection(id: string): void
  getModels(connectionId: string): { at: number; models: ModelInfo[] } | undefined
  putModels(connectionId: string, models: ModelInfo[]): void

  /** Newest first. */
  getPeerComments?(owner: string, repo: string, host?: string): PeerComment[]

  getSettings(): Settings
  updateSettings(patch: Partial<Settings>): Settings
  close(): void
}

// ------------------------------------------------------------------ 1B github/

export type ToolName = "gh" | "glab" | "git" | "opencode" | "agy" | "claude" | "codex"

export interface ToolRunner {
  /** Absolute path, or undefined when not installed. */
  resolve(tool: ToolName): Promise<string | undefined>
  /** Forget found paths: the person changed a path or asked to check again. */
  reset(): void
  /** Arguments are never passed through a shell. Throws AppError (tool_missing, timeout, aborted, ...). */
  run(
    tool: ToolName,
    args: string[],
    opts?: {
      cwd?: string
      input?: string
      timeoutMs?: number
      signal?: AbortSignal
      maxBytes?: number
      /** Added to the environment. */
      env?: Record<string, string>
      /** Resolve for a failing exit code too. For programs that explain a failure on stdout. */
      anyExit?: boolean
    },
  ): Promise<{ stdout: string; stderr: string; code?: number | null }>
}

export interface IssueComment {
  id: number
  nodeId: string
  author: string
  body: string
  url: string
  createdAt: string
  updatedAt: string
  /** The writer's role in the repository, in GitHub's words. */ association?: string
}
export type PRKey = Pick<PRRecord, "id" | "url" | "owner" | "repo" | "number">

/** `cause` says why a stale cached copy was served. */
export interface Fetched<T> {
  data: T
  stale: boolean
  cause?: AppError
}

export interface PRCommit {
  sha: string
  message: string
}

/** An open pull request that is the person's to deal with. */
export interface MyPR {
  url: string
  owner: string
  repo: string
  number: number
  title: string
  author: string | null
  files: number
  additions: number
  deletions: number
  createdAt: number
  role: "author" | "assigned"
  /** GitHub is waiting for their review. A review they send ends that, until someone asks again. */
  asked?: true
  /** It is assigned to them, whoever opened it. */
  assigned?: true
}

/** A comment somebody left on a line of a pull request. */
export interface PeerComment {
  author: string
  body: string
  path: string
  /** The end of the diff it is about. */ hunk: string
  url: string
  createdAt: number
}

export interface PRSearch {
  /** The newest comments on lines in a repository's pull requests, without those of bots and without replies. On GitHub unless `host` names a GitLab. */
  reviewComments(owner: string, repo: string, onRead?: (looked: number) => void, host?: string): Promise<PeerComment[]>
  /** Pull requests in the repositories the person can use, or that involve them. */
  find(query: string): Promise<{ prs: FoundPR[]; more: boolean; /** Hosts that could not be searched. */ failed?: string[] }>
  /** Every open one they opened, are assigned to, or are asked to review. `complete` names the hosts that held none back, `failed` those that gave no answer. */
  mine(): Promise<{ prs: MyPR[]; complete: string[]; failed?: string[] }>
}

/** A code host. github/ implements it through `gh`, gitlab/ through `glab`. */
export interface GitHub {
  /** Who is signed in where `pr` is, or on GitHub without one. Undefined only when signed out. `force` reads it again, as anything being published must. */
  viewer(opts?: { force?: boolean; pr?: PRKey }): Promise<string | undefined>
  /** `stale` is true when the cache was served because GitHub failed. */
  details(pr: PRKey, opts?: { force?: boolean }): Promise<Fetched<PRDetails>>
  files(pr: PRKey, opts?: { force?: boolean }): Promise<Fetched<PRFile[]>>
  /** Unified diff per file, keyed by new path. */
  diffs(
    pr: PRKey,
    opts?: { force?: boolean },
  ): Promise<Fetched<Record<string, string>> & { /** Files GitHub gave no diff for. */ missing?: string[] }>
  /** Uncached: used right before publishing. */
  headSha(pr: PRKey): Promise<string>
  /** The first 100, oldest first. */
  commits(pr: PRKey): Promise<PRCommit[]>
  readFileAt(pr: PRKey, sha: string, path: string): Promise<string | undefined>
  /** Who last changed each line of a file, as of a commit. Empty when the file is not there. */
  blame(pr: PRKey, commit: string, path: string): Promise<BlameRange[]>
  /** Where the pull request's changes start from: removed lines are numbered as of this commit. */
  mergeBase(pr: PRKey, base: string, head: string): Promise<string>
  comments(pr: PRKey): Promise<IssueComment[]>
  /** Every conversation: on lines, on files and on the whole pull request. Not what is still a draft. */
  threads(pr: PRKey, opts?: { force?: boolean }): Promise<Fetched<HostThread[]>>
  createComment(pr: PRKey, body: string): Promise<IssueComment>
  updateComment(pr: PRKey, id: number, body: string): Promise<IssueComment>
  /** Folds the comment away as settled. */
  minimizeComment(pr: PRKey, nodeId: string): Promise<void>
  /** `notice`: the review is there, but the host did not take all of it as asked. */
  submitReview(
    pr: PRKey,
    review: {
      event: ReviewEvent
      body: string
      commitSha: string
      /** On lines of the diff. */ comments?: {
        path: string
        side: "old" | "new"
        line: number
        startLine?: number
        body: string
      }[]
    },
  ): Promise<{ notice?: string } | void>
}

// ------------------------------------------------------------------ 1C sessions/

export interface SessionTranscript {
  ref: SessionRef
  messages: TranscriptMessage[]
}
export interface FileMap {
  /** Repo-relative path → sessions that edited it. */
  byFile: Record<string, FileSessionLink[]>
  /** `${agent}:${sessionId}` → number of PR files edited. */
  sessionHits: Record<string, number>
}

export interface Sessions {
  transcripts(pr: PRRecord): Promise<SessionTranscript[]>
  fileMap(pr: PRRecord, files: PRFile[]): Promise<FileMap>
  /** Finds sessions with evidence for this PR. Returns them; the caller stores them. */
  discover(pr: PRRecord, files: PRFile[], details?: PRDetails): Promise<{ sessions: SessionRef[]; directory?: string; candidates: number }>
}

/** Pure functions exported by sessions/ (ported from src/chunks.ts, transcripts.ts, touches.ts, github.ts). */
export interface DiffTools {
  /** Prefers the real diff, else builds one from the API patch. */
  fileDiff(file: PRFile, diffs: Record<string, string>): string | undefined
  /**
   * With a diff: byte-compatible with the plugin's diffHashFor, since published contexts depend on it.
   * Without one: also covers `file.sha`, so a binary or oversized file that changes makes its verdict stale.
   */
  diffHash(file: PRFile, diff: string | undefined): string
  chunkDiff(diff: string): { preambleEnd: number; chunks: DiffChunk[] }
  chunkText(diff: string, preambleEnd: number, chunk: DiffChunk): string
  changedLines(diff: string): string[]
  buildDigest(transcripts: SessionTranscript[], sessionHits?: Record<string, number>): string
  renderFileHistory(path: string, links: FileSessionLink[], chunk?: { label: string; lines: string[] }): string
}

// ------------------------------------------------------------------ 1D llm/

export interface Llm {
  /** Throws AppError("no_model") when the connection is gone or has no key it needs. */
  client(connectionId: string): LlmClient
  /** Runs `fn` within the connection's parallel limit. Aborting while queued gives up the place and throws "aborted". */
  limit<T>(connectionId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>
  setSecret(connectionId: string, secret: string | null): void
}

// ------------------------------------------------------------------ 5A publish/ (used by 1E review/)

/** The imported context, already checked: valid, size-capped and written by the PR author. */
export interface RemoteContextReader {
  /** Reusable brief when the author's diff hash matches the current one. */
  brief(prId: string, path: string, diffHash: string): Brief | undefined
  fileHistory(prId: string, path: string): string | undefined
  digest(prId: string): string | undefined
  /** Opening asks per session, for the brief prompt. */
  asks(prId: string): string | undefined
  /** What the author wrote for the next reviewer. `diffHash` is the version of the file a flag is about. */
  forReviewer(
    prId: string,
  ):
    | { note?: string; flags: { path: string; note: string; diffHash: string }[]; comments: NonNullable<RemoteContextInfo["comments"]> }
    | undefined
}
