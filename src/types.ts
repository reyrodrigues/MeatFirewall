export type AgentKind = "claude-code" | "opencode" | "antigravity" | "manual"

/** One authoring session attached to a PR. */
export interface SessionRef {
  agent: AgentKind
  sessionId: string
  /** Claude Code JSONL transcript path, when known. */
  transcriptPath?: string
  cwd?: string
  recordedAt: number
  /** Found by history discovery rather than a capture hook. */
  discovered?: boolean
  /** Why discovery attached it: "mentions PR", "on branch …", "edited N PR files". */
  evidence?: string[]
}

/** Where a chunked (large-file) review stands. */
export interface ChunkProgress {
  current: number
  reviewed: number[]
  /** Chunk count when progress was recorded; a mismatch (PR updated) resets progress. */
  total: number
}

/** A PR registered by a hook (or added manually). Persisted on disk. */
export interface PRRecord {
  /** owner-repo-number */
  id: string
  url: string
  owner: string
  repo: string
  number: number
  /** Agent that opened the PR. */
  agent: AgentKind
  /** Working directory the PR was opened from. */
  directory?: string
  branch?: string
  sessions: SessionRef[]
  /** OpenCode session id of the reviewer chat for this PR. */
  reviewSessionId?: string
  /** Model last applied to the reviewer session. */
  reviewModel?: { providerID: string; id: string; variant?: string }
  /** Last time history discovery scanned for this PR's sessions. */
  discoveredAt?: number
  /** Chunked-review progress for large files, keyed by repo-relative path. */
  progress?: Record<string, ChunkProgress>
  /** The human's per-file verdicts, gathered into one GitHub review. */
  verdicts?: Record<string, FileVerdict>
  /** The self-review context comment this tool published on the PR. */
  contextComment?: { id: number; url: string; at: number; resolved: boolean }
  /** Last GitHub review submitted from MeatFirewall. */
  submittedReview?: { event: ReviewEvent; at: number }
  createdAt: number
  updatedAt: number
}

/** One changed file in a PR (GitHub API shape, normalized). */
export interface PRFile {
  path: string
  previousPath?: string
  status: string
  additions: number
  deletions: number
  /** Hunk body from the GitHub API (no ---/+++ headers). May be absent for huge/binary files. */
  patch?: string
}

export interface PRDetails {
  title: string
  body: string
  state: string
  headRef: string
  baseRef: string
  author: string
  additions: number
  deletions: number
  changedFiles: number
}

/** A normalized message from any authoring transcript. */
export interface TranscriptMessage {
  role: "user" | "assistant"
  text: string
  timestamp?: number
  tools?: string[]
}

/**
 * One file modification observed in an authoring session, extracted from the
 * transcript. Carries the intent around it so the reviewer can explain the edit.
 */
export interface FileTouch {
  /** Path as reported by the tool (usually absolute). Empty for shell touches. */
  path: string
  /** edit/write/delete come from file tools; shell is a mutating command that may mention the file. */
  op: "edit" | "write" | "delete" | "shell"
  tool: string
  timestamp?: number
  /** Working directory of the tool call, when the transcript records it (relative paths resolve here). */
  cwd?: string
  /** Subagent id when the edit was made by a delegated agent. */
  subagent?: string
  /** User instruction in effect when the edit happened (truncated). */
  prompt?: string
  /** Assistant text in the same turn right before the tool call (truncated). */
  rationale?: string
  /** Short summary of the change (old/new snippet, written content head). */
  change?: string
  /** Shell command, for op === "shell" (only the segments that write). */
  command?: string
  /**
   * Strings a PR path must appear in for a shell touch to count: whole segments
   * for explicit writers (sed -i, mv, rm, formatters), only the target for redirects.
   */
  targets?: string[]
}

/** Sessions that touched one PR file, with the touches that matched. */
export interface FileSessionLink {
  agent: AgentKind
  sessionId: string
  transcriptPath?: string
  edits: number
  shellMentions: number
  firstAt?: number
  lastAt?: number
  touches: FileTouch[]
}

/** A message in the reviewer chat. */
export interface ChatMessage {
  id: string
  role: "user" | "assistant"
  text: string
  pending?: boolean
  /** The file the exchange is about (the brief it was asked against). */
  path?: string | null
}

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT"

export interface FileVerdict {
  verdict: "approved" | "changes"
  note?: string
  at: number
}

export interface PRSummary {
  id: string
  url: string
  owner: string
  repo: string
  number: number
  title?: string | null
  agent: AgentKind
  sessionCount: number
  createdAt: number
}