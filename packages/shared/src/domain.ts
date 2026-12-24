/** Domain types shared by the core and the UI. Names follow the original plugin where they still apply. */
import { z } from "zod"

export const agentKind = z.enum(["claude-code", "opencode", "antigravity", "codex", "manual"])
export type AgentKind = z.infer<typeof agentKind>

/** An LLM host + model + effort. `effort` is one of the levels the model itself reports. */
export const modelRef = z.object({ connectionId: z.string(), modelId: z.string(), effort: z.string().optional() })
export type ModelRef = z.infer<typeof modelRef>

export const sessionRef = z.object({
  agent: agentKind,
  sessionId: z.string(),
  transcriptPath: z.string().optional(),
  cwd: z.string().optional(),
  recordedAt: z.number(),
  /** Found by history discovery rather than a capture hook. */
  discovered: z.boolean().optional(),
  /** "mentions PR", "on branch x", "edited N PR files". */
  evidence: z.array(z.string()).optional(),
})
export type SessionRef = z.infer<typeof sessionRef>

export const prFile = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  /** Hunk body from the GitHub API. Absent for huge or binary files. */
  patch: z.string().optional(),
  /** Git blob id of the new content. Tells versions of a file apart when there is no diff to hash. */
  sha: z.string().optional(),
})
export type PRFile = z.infer<typeof prFile>

export const prDetails = z.object({
  title: z.string(),
  body: z.string(),
  state: z.string(),
  headRef: z.string(),
  baseRef: z.string(),
  headSha: z.string(),
  baseSha: z.string(),
  author: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
})
export type PRDetails = z.infer<typeof prDetails>

export const reviewEvent = z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"])
export type ReviewEvent = z.infer<typeof reviewEvent>

export const verdict = z.object({
  verdict: z.enum(["approved", "changes"]),
  note: z.string().optional(),
  at: z.number(),
  /** Diff hash the verdict was given for. A different current hash makes the verdict stale. */
  diffHash: z.string(),
})
export type Verdict = z.infer<typeof verdict>

export const chunkProgress = z.object({
  current: z.number().int(),
  reviewed: z.array(z.number().int()),
  total: z.number().int(),
  /** Content key of each entry in `reviewed`, in the same order. An entry without one is not trusted. */
  keys: z.array(z.string()).optional(),
})
export type ChunkProgress = z.infer<typeof chunkProgress>

export const contextCommentRef = z.object({ id: z.number(), url: z.string(), at: z.number(), resolved: z.boolean() })

/** A PR as stored. Per-file state lives in FileState. */
export const prRecord = z.object({
  /** owner-repo-number */
  id: z.string(),
  url: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  agent: agentKind,
  directory: z.string().optional(),
  branch: z.string().optional(),
  sessions: z.array(sessionRef),
  reviewModel: modelRef.optional(),
  discoveredAt: z.number().optional(),
  /** The person is done with it: it is out of the list, and everything about it is kept. */
  closedAt: z.number().optional(),
  /** Listed because GitHub says it is theirs, not because anyone added it. */
  found: z.boolean().optional(),
  /** File the autopilot stopped on. */
  autopilotPath: z.string().optional(),
  contextComment: contextCommentRef.optional(),
  submittedReview: z
    .object({ event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT", "CONTEXT"]), at: z.number(), headSha: z.string().optional() })
    .optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type PRRecord = z.infer<typeof prRecord>

export const fileState = z.object({
  path: z.string(),
  reviewed: z.boolean(),
  /** The diff that was marked as reviewed. Another diff is not reviewed. */
  reviewedHash: z.string().optional(),
  verdict: verdict.optional(),
  progress: chunkProgress.optional(),
})
export type FileState = z.infer<typeof fileState>

export const transcriptMessage = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  timestamp: z.number().optional(),
  tools: z.array(z.string()).optional(),
})
export type TranscriptMessage = z.infer<typeof transcriptMessage>

export const fileTouch = z.object({
  path: z.string(),
  op: z.enum(["edit", "write", "delete", "shell"]),
  tool: z.string(),
  timestamp: z.number().optional(),
  cwd: z.string().optional(),
  subagent: z.string().optional(),
  prompt: z.string().optional(),
  rationale: z.string().optional(),
  change: z.string().optional(),
  command: z.string().optional(),
  targets: z.array(z.string()).optional(),
})
export type FileTouch = z.infer<typeof fileTouch>

export const fileSessionLink = z.object({
  agent: agentKind,
  sessionId: z.string(),
  transcriptPath: z.string().optional(),
  edits: z.number(),
  shellMentions: z.number(),
  firstAt: z.number().optional(),
  lastAt: z.number().optional(),
  touches: z.array(fileTouch),
})
export type FileSessionLink = z.infer<typeof fileSessionLink>

export const diffChunk = z.object({
  index: z.number().int(),
  /** [start, end) line ranges in the file's diff text, in presentation order. */
  ranges: z.array(z.tuple([z.number().int(), z.number().int()])),
  startLine: z.number().int(),
  endLine: z.number().int(),
  header: z.string(),
  oldStart: z.number().int(),
  newStart: z.number().int(),
  additions: z.number().int(),
  deletions: z.number().int(),
})
export type DiffChunk = z.infer<typeof diffChunk>

/** What a model worked out about a pull request that came without context. Nobody's own words. */
export const writtenContext = z.object({
  summary: z.string(),
  /** `stated`: the author says so, in the place named by `from`. Otherwise it was inferred from there. */
  goals: z.array(z.object({ text: z.string(), stated: z.boolean(), from: z.string() })),
  /** In the diff, but in neither title, description nor commits. */
  unannounced: z.array(z.string()),
  /** What the commits or description claim and the diff does not show. */
  unsupported: z.array(z.string()),
  questions: z.array(z.string()),
  /** Path → what its change is for. */
  files: z.record(z.string(), z.string()),
  /** Paths, most important to review first. Missing in what older versions wrote. */
  order: z.array(z.string()).optional(),
  /** Path → what it is, for files with nothing to review. A proposal: the core decides whether it holds. */
  skip: z.record(z.string(), z.string()).optional(),
  commits: z.number(),
  model: z.string(),
  createdAt: z.number(),
  /** Whose app worked it out and uploaded it. Missing when it was worked out here. */
  sharedBy: z.string().optional(),
})
export type WrittenContext = z.infer<typeof writtenContext>

export const intentMatch = z.enum(["matches", "partial", "diverges", "unexplained"])
export type IntentMatch = z.infer<typeof intentMatch>

/**
 * One walkthrough step. `rows` are inclusive [from, to] 0-based line indexes into the
 * file's unified diff text (the same coordinates as DiffChunk.ranges).
 */
export const briefStep = z.object({
  title: z.string(),
  note: z.string(),
  rows: z.array(z.tuple([z.number().int(), z.number().int()])).min(1),
})
export type BriefStep = z.infer<typeof briefStep>

export const brief = z.object({
  v: z.literal(2),
  path: z.string(),
  /** Absent for a file brief; the chunk index for a chunk brief. */
  chunkIndex: z.number().int().optional(),
  lowTouch: z.boolean(),
  lowTouchReason: z.string().optional(),
  /** 0 low touch, 1 trivial … 5 critical. */
  severity: z.number().int().min(0).max(5),
  title: z.string(),
  what: z.string(),
  why: z.string(),
  intent: intentMatch,
  concerns: z.array(z.string()),
  /** Where each concern is, in the order of `concerns` and the coordinates of `steps`. Empty for one that is nowhere in particular. */
  concernRows: z.array(z.array(z.tuple([z.number().int(), z.number().int()]))).optional(),
  /** What a colleague would likely say to this change, going by a comment of theirs on an earlier one. Never published. */
  remarks: z
    .array(
      z.object({
        author: z.string(),
        text: z.string(),
        /** The earlier comment, and where it is. */
        said: z.string(),
        url: z.string(),
        rows: z.array(z.tuple([z.number().int(), z.number().int()])),
      }),
    )
    .optional(),
  steps: z.array(briefStep),
  /** Short names for the chunks of a large file, by chunk index. */
  chunkTitles: z.array(z.string()).optional(),
  sessions: z.array(z.string()),
  /** File diff hash, or the chunk's content hash for a chunk brief. */
  diffHash: z.string(),
  model: z.string().optional(),
  origin: z.enum(["local", "imported"]),
  importedFrom: z.string().optional(),
  createdAt: z.number(),
  error: z.string().optional(),
})
export type Brief = z.infer<typeof brief>

export const chatMessage = z.object({
  id: z.string(),
  prId: z.string(),
  path: z.string(),
  chunkIndex: z.number().int().optional(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  /** What the model thought on the way to its answer. Never sent back to it, and never published. */
  reasoning: z.string().optional(),
  /** From the first of it to the last, with the tool calls in between. */
  reasoningMs: z.number().optional(),
  status: z.enum(["queued", "streaming", "done", "stopped", "error"]),
  error: z.string().optional(),
  model: modelRef.optional(),
  createdAt: z.number(),
})
export type ChatMessage = z.infer<typeof chatMessage>

/** Something the person wrote about one line. Kept here until it goes out with their review. */
export const lineComment = z.object({
  id: z.string(),
  prId: z.string(),
  path: z.string(),
  /** `old` for a removed line, numbered as before the change. */
  side: z.enum(["old", "new"]),
  line: z.number().int().positive(),
  /** The first line, for one about several. `line` is then the last, and `quote` holds them all. */
  startLine: z.number().int().positive().optional(),
  /** The code it was written about, to find the line again when the diff changes. */
  quote: z.string(),
  body: z.string().min(1),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Set once posted with a review. It cannot be changed here after that. */
  sentAt: z.number().optional(),
  /** What was posted, where that is not `body` word for word: a secret or a local path was taken out. */
  sentBody: z.string().optional(),
})
export type LineComment = z.infer<typeof lineComment>

/** A conversation on the pull request itself, read from GitHub or GitLab. Written by others: never trusted. */
export const hostThread = z.object({
  id: z.string(),
  /** Null for one about the whole pull request. */
  path: z.string().nullable(),
  side: z.enum(["old", "new"]),
  /** Null for one about the whole file. */
  line: z.number().int().positive().nullable(),
  /** The first line, for one about several. */
  startLine: z.number().int().positive().optional(),
  resolved: z.boolean(),
  /** Written about an earlier version of the code: its line number may mean another line now. */
  outdated: z.boolean(),
  comments: z.array(z.object({ author: z.string(), body: z.string(), url: z.string(), at: z.string() })).min(1),
  /** Why it has nothing for a reviewer, as the reviewer model sees it. Shown folded, never left out. */
  irrelevant: z.string().optional(),
})
export type HostThread = z.infer<typeof hostThread>

/** Where the reviewer can ask to go, in the chat. None of these decides anything about a file. */
export const MOVE_ACTIONS = [
  "next",
  "next_file",
  "previous_file",
  "open_file",
  "next_chunk",
  "previous_chunk",
  "open_chunk",
  "next_step",
  "previous_step",
  "back",
  "play",
  "pause",
] as const
export const reviewMove = z.object({
  action: z.enum(MOVE_ACTIONS),
  /** For open_file. */
  path: z.string().optional(),
  /** For open_chunk, 0-based. */
  chunkIndex: z.number().int().optional(),
  /** Asked in the chat of the new place once there. */
  thenAsk: z.string().optional(),
})
export type ReviewMove = z.infer<typeof reviewMove>

export const LARGE_FILE_LINES = 1000
export const isLargeFile = (f: Pick<PRFile, "additions" | "deletions">): boolean => f.additions + f.deletions > LARGE_FILE_LINES
/**
 * Moved and nothing else. The counts cannot prove it: GitHub also reports 0/0 for a binary file that
 * changed, and for any file past its diff limits. Only the diff can, so without one it is not a move.
 */
export const isPureRename = (f: Pick<PRFile, "status" | "additions" | "deletions"> | undefined, diff?: string): boolean =>
  Boolean(f && f.status === "renamed" && f.additions === 0 && f.deletions === 0 && diff && /^similarity index 100%$/m.test(diff))

/** Severity words in the app. Published comments keep the original words ("medium" for 3). */
export const SEVERITY_LABELS = ["No review needed", "Trivial", "Low", "Moderate", "High", "Critical"] as const
