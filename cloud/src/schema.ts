/**
 * What may be synced. Objects are strict: keys, transcripts, raw diffs and local paths have no
 * field to travel in, and sending one (say `directory`) is an error rather than silently kept.
 */
import { z } from "zod"
import { agentKind, brief, chatMessage, verdict } from "./contract.ts"

export const LIMITS = {
  pushBytes: 2 * 1024 * 1024,
  pushChanges: 200,
  itemBytes: 128 * 1024,
  pullDefault: 100,
  pullMax: 200,
  itemsPerUser: 100_000,
  contextBytes: 5 * 1024 * 1024,
  snapshotsPerUser: 200,
  snapshotBytesPerUser: 200 * 1024 * 1024,
  linksPerSnapshot: 20,
  linkDaysDefault: 90,
  linkDaysMax: 365,
  clockSkewMs: 5 * 60_000,
} as const

const prId = z.string().min(1).max(300)
/** Repository-relative only, so a local absolute path cannot be synced as a key. */
const repoPath = z.string().min(1).max(1000).refine((p) => !/^([/\\~]|[A-Za-z]:)/.test(p) && !p.split("/").includes(".."), "must be a path inside the repository")
const chunkKey = z.string().max(20).regex(/^\d*$/)
const id = z.string().min(1).max(100)
const updatedAt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const httpsUrl = z.url({ protocol: /^https$/ }).max(500)

/** The PR record without what is local to one Mac: directory, sessions, autopilot position, model. */
const prData = z.strictObject({
  url: httpsUrl,
  owner: z.string().max(100),
  repo: z.string().max(100),
  number: z.number().int().positive(),
  agent: agentKind,
  branch: z.string().max(300).optional(),
  contextComment: z.strictObject({ id: z.number(), url: httpsUrl, at: z.number(), resolved: z.boolean() }).optional(),
  submittedReview: z.strictObject({ event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT", "CONTEXT"]), at: z.number(), headSha: z.string().max(64).optional() }).optional(),
  createdAt: z.number(),
})

/** No `current` chunk: the reading position is not synced. */
const fileStateData = z.strictObject({
  reviewed: z.boolean(),
  verdict: verdict.strict().optional(),
  progress: z.strictObject({ reviewed: z.array(z.number().int()).max(10_000), total: z.number().int() }).optional(),
})

const live = { updatedAt, deleted: z.literal(false) }
const gone = { updatedAt, deleted: z.literal(true) }
const prKey = { kind: z.literal("pr"), prId }
const fileKey = { kind: z.literal("fileState"), prId, path: repoPath }
const briefKey = { kind: z.literal("brief"), prId, path: repoPath, chunkKey }
const chatKey = { kind: z.literal("chatMessage"), prId, id }

export const change = z.union([
  z.strictObject({ ...prKey, ...live, data: prData }),
  z.strictObject({ ...prKey, ...gone }),
  z.strictObject({ ...fileKey, ...live, data: fileStateData }),
  z.strictObject({ ...fileKey, ...gone }),
  z.strictObject({ ...briefKey, ...live, data: brief.strict() }),
  z.strictObject({ ...briefKey, ...gone }),
  // Chat is append-only: there is no chat tombstone. Deleting the PR removes its messages.
  z.strictObject({ ...chatKey, ...live, data: chatMessage.strict().extend({ status: z.enum(["done", "stopped", "error"]) }) }),
]).superRefine((c, ctx) => {
  if (c.deleted) return
  const mismatch =
    (c.kind === "brief" && (c.data.path !== c.path || String(c.data.chunkIndex ?? "") !== c.chunkKey)) ||
    (c.kind === "chatMessage" && (c.data.id !== c.id || c.data.prId !== c.prId))
  if (mismatch) ctx.addIssue({ code: "custom", message: "data does not match its key" })
})
export type Change = z.infer<typeof change>

export const pushRequest = z.strictObject({ accountId: z.uuid(), changes: z.array(change).min(1).max(LIMITS.pushChanges) })
export const pullQuery = z.strictObject({
  cursor: z.string().regex(/^\d{1,15}$/).default("0").transform(Number),
  limit: z.string().regex(/^\d{1,3}$/).optional().transform((v) => Math.min(Math.max(Number(v ?? LIMITS.pullDefault), 1), LIMITS.pullMax)),
})
export const contextRequest = z.strictObject({
  accountId: z.uuid(),
  prId,
  /** The review context. Its own format is validated by whoever imports it. */
  context: z.record(z.string(), z.unknown()),
  expiresInDays: z.number().int().min(1).max(LIMITS.linkDaysMax).default(LIMITS.linkDaysDefault),
})
