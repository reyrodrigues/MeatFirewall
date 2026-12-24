/**
 * The contract between the UI and the core. Newline-delimited JSON-RPC 2.0 over the
 * sidecar's stdin/stdout, relayed by Rust. Change this file only in its own commit.
 */
import { z } from "zod"
import {
  agentKind,
  brief,
  chatMessage,
  chunkProgress,
  diffChunk,
  fileSessionLink,
  hostThread,
  lineComment,
  modelRef,
  reviewMove,
  prDetails,
  prRecord,
  reviewEvent,
  verdict,
  writtenContext,
} from "./domain.ts"
import { errorCode } from "./errors.ts"
import { connection, modelInfo } from "./llm.ts"
import { settings } from "./settings.ts"

const ok = z.object({ ok: z.literal(true) })
const pr = z.object({ prId: z.string() })
const prPath = pr.extend({ path: z.string() })

export const prSummary = z.object({
  id: z.string(),
  url: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  agent: agentKind,
  sessionCount: z.number(),
  files: z.number().nullable(),
  additions: z.number().nullable(),
  deletions: z.number().nullable(),
  createdAt: z.number(),
  /** Merged or closed on the host. No list shows it. It is here so that the one on screen stays open. */
  ended: z.boolean().optional(),
  /** Open on GitHub, and theirs: they opened it, or were assigned or asked to review it. */
  role: z.enum(["author", "assigned"]).nullable(),
  /** Why it waits for them: a review was requested from them, or it is assigned to them. Also one they opened themselves. */
  waiting: z.enum(["review", "assigned"]).optional(),
  /** Files with a verdict, also one given on an older diff. */
  decided: z.number().optional(),
  /** When the review or the context was sent to GitHub. */
  sentAt: z.number().nullable().optional(),
})
export type PRSummary = z.infer<typeof prSummary>

/** A pull request on GitHub that need not be in the app. */
export const foundPR = z.object({
  url: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  author: z.string().nullable(),
  state: z.enum(["open", "draft"]),
  updatedAt: z.string(),
})
export type FoundPR = z.infer<typeof foundPR>

/** A file row: everything the left pane needs except its brief. */
export const fileRow = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  hasDiff: z.boolean(),
  sessionCount: z.number(),
  large: z.boolean(),
  pureRename: z.boolean(),
  lowTouch: z.boolean(),
  lowTouchReason: z.string().nullable(),
  /** Low touch because the model found nothing to review in it, not by a rule. */
  skipped: z.boolean().optional(),
  diffHash: z.string(),
  reviewed: z.boolean(),
  verdict: verdict.nullable(),
  verdictStale: z.boolean(),
  progress: chunkProgress.nullable(),
  /** Set on a file that needs a verdict although there is nothing to show: why not. */
  noDiffReason: z.string().nullable().optional(),
  /** The sessions that touched it. */
  sessionIds: z.array(z.string()).optional(),
})
export type FileRow = z.infer<typeof fileRow>

/** Lines that were last changed by the same commit, numbered from 1. */
export const blameRange = z.object({
  start: z.number(),
  end: z.number(),
  sha: z.string(),
  url: z.string(),
  title: z.string(),
  author: z.string(),
  at: z.number(),
})
export type BlameRange = z.infer<typeof blameRange>

export const remoteContextInfo = z.object({
  url: z.string(),
  author: z.string(),
  updatedAt: z.string(),
  files: z.number(),
  sessions: z.number(),
  reusedBriefs: z.number(),
  /** What the author wrote for their colleagues: a summary, and notes on files that have not changed since. */
  note: z.string().optional(),
  flags: z.array(z.object({ path: z.string(), note: z.string() })).optional(),
  /** What the author wrote on single lines. `quote` is missing where the code was left out. */
  comments: z
    .array(lineComment.pick({ path: true, side: true, line: true, startLine: true, body: true }).extend({ quote: z.string().optional() }))
    .optional(),
})
export type RemoteContextInfo = z.infer<typeof remoteContextInfo>
export const prView = z.object({
  pr: prRecord,
  details: prDetails.nullable(),
  files: z.array(fileRow),
  /** Review order: least severe first, or most important first where the model ranked them. Low touch last. */
  order: z.array(z.string()),
  sessions: z.array(
    z.object({
      agent: agentKind,
      sessionId: z.string(),
      touchedFiles: z.number(),
      evidence: z.array(z.string()),
      firstAsk: z.string().nullable(),
    }),
  ),
  viewer: z.object({ login: z.string(), isAuthor: z.boolean() }).nullable(),
  remoteContext: remoteContextInfo.nullable(),
  /** Worked out by the model. Only while there is neither a session nor the author's own context. */
  writtenContext: writtenContext.nullable().optional(),
  /** Data came from the cache because GitHub could not be reached. */
  stale: z.boolean(),
  error: z.object({ code: errorCode, message: z.string() }).nullable(),
})
export type PRView = z.infer<typeof prView>

export const briefsState = z.object({
  status: z.enum(["idle", "running", "done", "error"]),
  done: z.number(),
  total: z.number(),
  error: z.string().nullable(),
  briefs: z.array(brief),
  order: z.array(z.string()),
})
export type BriefsState = z.infer<typeof briefsState>

export const secretFinding = z.object({ id: z.string(), kind: z.string(), where: z.string(), preview: z.string() })
const plannedComment = lineComment.pick({ id: true, path: true, side: true, line: true, startLine: true, body: true }).extend({
  placed: z.boolean(),
  /** The lines it is about, where the diff leaves those out and it goes on the nearest line instead. */
  about: lineComment.pick({ line: true, startLine: true }).optional(),
})
export const submitPlan = z.object({
  /** CONTEXT: the author's first pass, uploaded as a context comment for their colleagues. */
  event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT", "CONTEXT"]),
  self: z.boolean(),
  ready: z.boolean(),
  decided: z.number(),
  total: z.number(),
  approved: z.array(z.string()),
  changes: z.array(z.object({ path: z.string(), note: z.string() })),
  stale: z.array(z.string()),
  summary: z.string(),
  body: z.string(),
  headSha: z.string(),
  /** Identifies what is shown here. submit.review sends it back and is refused when it no longer holds. */
  planHash: z.string(),
  /** What looks like a secret in the body. Replaced there unless its id is in keepSecrets. */
  secrets: z.array(secretFinding),
  /** Comments on lines that go with it. The ones that are not `placed` on their line are part of the body. */
  comments: z.array(plannedComment),
  /** What the model worked out in place of missing context. Posted as a comment of its own with the review, for the next reviewer. */
  sharedContext: z.object({ body: z.string() }).nullable().optional(),
  /** Files the app could not show and that have no verdict. Say so before publishing. */
  unseen: z.array(z.string()),
})
export type SubmitPlan = z.infer<typeof submitPlan>

export const contextPreview = z.object({
  body: z.string(),
  chars: z.number(),
  limit: z.number(),
  dropped: z.array(z.string()),
  counts: z.object({
    sessions: z.number(),
    prompts: z.number(),
    briefs: z.number(),
    edits: z.number(),
    verdicts: z.number(),
    qa: z.number(),
  }),
  /** No agent session was found, so what the model worked out goes along. */
  inferred: z.boolean().optional(),
  secrets: z.array(secretFinding),
  updatesExisting: z.boolean(),
  /** The author's comments not posted yet. The `placed` ones go on their lines too, as one review. The body holds all of them. */
  comments: z.array(plannedComment),
  /** Identifies the exact body and comments. submit.context sends it back. */
  previewHash: z.string(),
})
export type ContextPreview = z.infer<typeof contextPreview>

export const agentStatus = z.object({
  agent: z.enum(["claude-code", "opencode", "antigravity"]),
  detected: z.boolean(),
  installed: z.enum(["no", "yes", "legacy", "outdated"]),
  configPath: z.string().nullable(),
  lastEventAt: z.number().nullable(),
  error: z.string().nullable(),
})
export const toolStatus = z.object({
  name: z.enum(["gh", "glab", "git", "opencode", "agy", "claude", "codex"]),
  path: z.string().nullable(),
  version: z.string().nullable(),
  ok: z.boolean(),
  detail: z.string().nullable(),
})

export const importCounts = z.object({ found: z.number(), imported: z.number(), present: z.number(), dropped: z.number() })
/** The last import of the plugin's files: counts by category, and everything left behind. */
export const importReport = z.object({
  at: z.number(),
  counts: z.record(z.string(), importCounts),
  skipped: z.array(z.object({ item: z.string(), reason: z.string() })),
})
export type ImportReport = z.infer<typeof importReport>
export const dataUsage = z.object({
  home: z.string(),
  /** app.db with its journal. */
  databaseBytes: z.number(),
  /** GitHub, touch and model caches, which are inside the database. */
  cacheBytes: z.number(),
  logsBytes: z.number(),
  /** The plugin's own files in the same folder. */
  legacyBytes: z.number(),
  lastImport: importReport.nullable(),
})
export type DataUsage = z.infer<typeof dataUsage>

export const searchHit = z.object({
  kind: z.enum(["diff", "brief", "chat"]),
  path: z.string(),
  text: z.string(),
  chunkIndex: z.number().int().optional(),
  /** diff: the 0-based line of the file's whole diff, and the line number in the file (the old one for a removed line). */
  row: z.number().int().optional(),
  line: z.number().int().optional(),
  change: z.enum(["add", "del", "same"]).optional(),
  messageId: z.string().optional(),
  role: z.enum(["user", "assistant"]).optional(),
})
export type SearchHit = z.infer<typeof searchHit>

const m = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O) => ({ input, output })

/** `host` is left out for GitHub. */
const repoKey = z.object({ owner: z.string(), repo: z.string(), host: z.string().optional() })
/** `at` is null for a repository whose comments were never read. */
const peerRepos = z.object({
  repos: z.array(
    repoKey.extend({
      comments: z.number(),
      people: z.array(z.string()),
      at: z.number().nullable(),
      /** Being read right now: how many comments it has gone through. */
      reading: z.number().optional(),
      /** Why the last time failed. What was kept before stays. */
      failed: z.string().optional(),
    }),
  ),
})

export const methods = {
  "core.hello": m(z.object({}), z.object({ version: z.string(), home: z.string() })),

  /** `checking`: nothing to show yet, and the hosts are still being asked. `prs.changed` follows. */
  "prs.list": m(
    z.object({}),
    z.object({
      prs: z.array(prSummary),
      checking: z.boolean().optional(),
      /** Whether the hosts have said which are theirs. Until then, that none waits for them is not known. `prs.changed` follows `asking`. */
      theirs: z.enum(["asking", "known", "failed"]).optional(),
    }),
  ),
  "prs.get": m(pr, prView),
  /** Searches the repositories the person can use on GitHub and GitLab. Without a query: the open ones, latest first. */
  "prs.find": m(
    z.object({ query: z.string().max(200) }),
    z.object({ prs: z.array(foundPR), more: z.boolean(), /** Hosts that could not be searched. */ failed: z.array(z.string()).optional() }),
  ),
  "prs.add": m(z.object({ url: z.string() }), pr),
  /** Takes it out of the list. Nothing changes on its host, and `prs.add` brings it back as it was. */
  "prs.close": m(pr, ok),
  "prs.remove": m(pr, ok),
  "prs.refresh": m(pr, prView),

  "files.diff": m(
    prPath,
    z.object({
      diff: z.string().nullable(),
      diffHash: z.string(),
      large: z.boolean(),
      chunks: z.array(diffChunk),
      progress: chunkProgress.nullable(),
    }),
  ),
  /** The whole file as of that commit. Null when there is none, or when it is binary or too large to show. */
  "files.text": m(prPath.extend({ headSha: z.string() }), z.object({ text: z.string().nullable() })),
  /** Who last changed each line: `new` as of the commit on screen, `old` as before the pull request. */
  "files.blame": m(prPath.extend({ side: z.enum(["old", "new"]), headSha: z.string() }), z.object({ ranges: z.array(blameRange) })),
  "files.sessions": m(prPath, z.object({ sessions: z.array(fileSessionLink) })),
  /** Remember where the reviewer is. For large files, also moves the chunk pointer. */
  "files.focus": m(
    prPath.extend({ chunkIndex: z.number().int().optional(), markReviewed: z.number().int().optional() }),
    z.object({ progress: chunkProgress.nullable() }),
  ),
  "files.setReviewed": m(prPath.extend({ reviewed: z.boolean() }), ok),

  /** Text in this PR's diffs, briefs and chat. Calls no model. `noDiff`: GitHub could not give the diffs, so they were not searched. */
  "search.pr": m(
    pr.extend({ query: z.string().min(1).max(200) }),
    z.object({ hits: z.array(searchHit), more: z.boolean(), noDiff: z.boolean() }),
  ),

  "briefs.get": m(pr, briefsState),
  /** Runs in the background; follow briefs.progress and brief.updated. */
  "briefs.start": m(
    pr.extend({ force: z.boolean().optional(), model: modelRef.optional() }),
    z.object({ started: z.boolean(), remoteContext: remoteContextInfo.nullable() }),
  ),
  /** The chunk brief, generated if needed. Prefetches the next chunk. */
  "briefs.chunk": m(prPath.extend({ chunkIndex: z.number().int() }), z.object({ brief: brief })),

  /** Includes the text so far of an answer that is still streaming. */
  "chat.list": m(prPath, z.object({ messages: z.array(chatMessage) })),
  /** Resolves with the person's message once stored. The answer arrives through chat.delta and chat.updated. */
  "chat.send": m(
    prPath.extend({
      text: z.string().min(1),
      chunkIndex: z.number().int().optional(),
      model: modelRef.optional(),
      /** The person typed it, so the model may move the review if that is what it asks. */ mayMove: z.boolean().optional(),
    }),
    z.object({ message: chatMessage }),
  ),
  /**
   * One answer runs per PR. With a path: stops that file's running answer or, if another file's
   * is running, withdraws this file's queued messages. Other queued messages still run.
   */
  "chat.stop": m(pr.extend({ path: z.string().optional() }), ok),

  /** `diffHash` is the one files.diff returned for what is on screen. The UI must send it, so unseen code is never approved. */
  "verdicts.set": m(
    prPath.extend({ diffHash: z.string().optional(), verdict: z.enum(["approved", "changes", "none"]), note: z.string().optional() }),
    z.object({ verdict: verdict.nullable() }),
  ),
  /** The person's own comments on lines. Nothing leaves this computer before submit.review or submit.context. */
  "comments.list": m(pr, z.object({ comments: z.array(lineComment) })),
  /** What is on the pull request already, from GitHub or GitLab. `stale`: it could not be reached, so this may be old. */
  /** `unjudged`: there are some that `comments.judge` has not looked at. */
  "comments.imported": m(pr, z.object({ threads: z.array(hostThread), stale: z.boolean(), unjudged: z.boolean() })),
  /** Has the reviewer model mark the irrelevant ones. Asks nothing when all were judged. */
  "comments.judge": m(pr, ok),
  /** With an id: rewords that comment. */
  "comments.save": m(
    prPath.extend({
      id: z.string().optional(),
      side: lineComment.shape.side,
      line: lineComment.shape.line,
      startLine: lineComment.shape.startLine,
      quote: z.string().max(100_000),
      body: z.string().max(20_000),
    }),
    z.object({ comment: lineComment }),
  ),
  "comments.delete": m(pr.extend({ id: z.string() }), ok),
  "submit.plan": m(pr.extend({ summary: z.string().optional(), keepSecrets: z.array(z.string()).optional() }), submitPlan),
  /**
   * Fails with head_moved when the PR changed since expectedHeadSha, and with conflict when the plan
   * behind planHash no longer holds, or this is the review last posted from here.
   */
  "submit.review": m(
    pr.extend({
      event: reviewEvent,
      body: z.string(),
      keepSecrets: z.array(z.string()).optional(),
      expectedHeadSha: z.string(),
      planHash: z.string(),
    }),
    /** `contextError`: the review is posted, but the context for the next reviewer is not. `notice`: the host did not take all of it as asked. */
    ok.extend({ contextError: z.string().optional(), notice: z.string().optional() }),
  ),
  "submit.contextPreview": m(pr.extend({ note: z.string().optional(), keepSecrets: z.array(z.string()).optional() }), contextPreview),
  "submit.context": m(
    pr.extend({
      note: z.string().optional(),
      keepSecrets: z.array(z.string()).optional(),
      expectedHeadSha: z.string(),
      previewHash: z.string(),
    }),
    z.object({
      url: z.string(),
      resolved: z.boolean(),
      updated: z.boolean(),
      chars: z.number(),
      /** How many comments are now on their lines, and why the others are not. Asking again never posts one twice. */
      posted: z.number(),
      commentsError: z.string().optional(),
    }),
  ),
  /** Only minimises the context comment already posted. not_found when there is none. */
  "submit.resolveContext": m(pr, z.object({ url: z.string(), resolved: z.boolean() })),

  /** The review comments colleagues left in a repository, kept here so that briefs can say what they would likely say. */
  "peers.list": m(z.object({}), peerRepos),
  /** Starts reading them, in place of what was kept before. `peers.changed` tells how it goes. */
  "peers.import": m(repoKey, peerRepos),
  /** Forgets them, and what briefs made of them. */
  "peers.delete": m(repoKey, peerRepos),

  "data.usage": m(z.object({}), dataUsage),
  /** Never verdicts, chats, briefs or the record of what was published. */
  "data.clearCaches": m(z.object({}), z.object({ freedBytes: z.number() })),

  "connections.list": m(z.object({}), z.object({ connections: z.array(connection) })),
  /** Keys are saved separately, through Rust. */
  "connections.save": m(
    connection.omit({ hasKey: true, lastTest: true, createdAt: true, id: true }).extend({ id: z.string().optional() }),
    z.object({ connection }),
  ),
  "connections.delete": m(z.object({ id: z.string() }), ok),
  "connections.test": m(
    z.object({ id: z.string(), modelId: z.string().optional() }),
    z.object({
      ok: z.boolean(),
      latencyMs: z.number(),
      model: z.string().optional(),
      error: z.object({ code: errorCode, message: z.string() }).optional(),
    }),
  ),
  "models.list": m(
    z.object({ refresh: z.boolean().optional() }),
    z.object({
      models: z.array(modelInfo),
      errors: z.array(z.object({ connectionId: z.string(), message: z.string() })),
      fetchedAt: z.number().nullable(),
    }),
  ),

  "settings.get": m(z.object({}), z.object({ settings })),
  /** Shallow-merges top-level keys. */
  "settings.update": m(z.object({ patch: z.record(z.string(), z.unknown()) }), z.object({ settings })),

  "agents.status": m(z.object({}), z.object({ agents: z.array(agentStatus) })),
  "agents.install": m(z.object({ agent: agentStatus.shape.agent }), z.object({ status: agentStatus })),
  "agents.uninstall": m(z.object({ agent: agentStatus.shape.agent }), z.object({ status: agentStatus })),
  "agents.testCapture": m(z.object({}), z.object({ received: z.boolean() })),
  "tools.status": m(
    z.object({ recheck: z.boolean().optional() }),
    z.object({
      tools: z.array(toolStatus),
      ghLogin: z.string().nullable(),
      gitlabLogins: z.array(z.object({ host: z.string(), login: z.string().nullable() })),
    }),
  ),
} as const

/** Sent by the Rust host only. Rust must refuse to relay these from the webview. */
export const hostMethods = {
  /**
   * `replay` marks a key re-sent from the Keychain at startup, as opposed to one just entered. The core
   * answers `refused` when its connection is gone or has had its key cleared; the host then deletes it.
   */
  "host.setSecret": m(
    z.object({ connectionId: z.string(), secret: z.string().nullable(), replay: z.boolean().optional(), boundUrl: z.string().optional() }),
    ok.extend({ refused: z.boolean().optional(), boundUrl: z.string().optional() }),
  ),
  "host.shutdown": m(z.object({}), ok),
} as const

export const events = {
  "prs.changed": z.object({}),
  "pr.updated": pr,
  "briefs.progress": pr.extend({ status: briefsState.shape.status, done: z.number(), total: z.number() }),
  "brief.updated": pr.extend({ brief }),
  "chat.delta": prPath.extend({ messageId: z.string(), delta: z.string() }),
  /** `reasoningMs` is how long the model has been thinking by now. */
  "chat.reasoning": prPath.extend({ messageId: z.string(), delta: z.string(), reasoningMs: z.number() }),
  "chat.updated": pr.extend({ message: chatMessage }),
  /** The model was asked to move the review. `path` and `chunkIndex` say where the question was asked. */
  "review.move": prPath.extend({ chunkIndex: z.number().int().optional(), move: reviewMove }),
  "comments.changed": pr,
  "capture.received": pr.extend({ title: z.string().nullable(), agent: agentKind }),
  /** An import went on, ended or failed: ask `peers.list`. */
  "peers.changed": z.object({}),
  "models.changed": z.object({}),
  toast: z.object({ kind: z.enum(["info", "success", "error"]), title: z.string(), description: z.string().optional() }),
} as const

export type Method = keyof typeof methods
export type Input<M extends Method> = z.input<(typeof methods)[M]["input"]>
export type Output<M extends Method> = z.output<(typeof methods)[M]["output"]>
export type EventName = keyof typeof events
export type EventPayload<E extends EventName> = z.output<(typeof events)[E]>

/** What the UI codes against. Implemented by the Tauri bridge and by the mock core. */
export interface CoreClient {
  call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>>
  on<E extends EventName>(event: E, cb: (payload: EventPayload<E>) => void): () => void
  /** Write-only: goes to the Keychain through Rust, never to the core's RPC. */
  setConnectionKey(connectionId: string, key: string | null): Promise<void>
}
