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
  /** Rows of synced data, tombstones included. */
  itemsPerUser: 100_000,
  /** Default for SYNC_BYTES_PER_USER: keys and data of synced rows. */
  syncBytesPerUser: 100 * 1024 * 1024,
  /** prId plus path, in UTF-8. Postgres cannot index much longer keys. */
  keyBytes: 2000,
  /** Tombstones are kept at least this long; a Mac that has been away longer may have to pull again. */
  tombstoneDays: 180,
  linksListed: 5000,
  contextBytes: 5 * 1024 * 1024,
  snapshotsPerUser: 200,
  snapshotBytesPerUser: 200 * 1024 * 1024,
  linksPerSnapshot: 20,
  linkDaysDefault: 90,
  linkDaysMax: 365,
  clockSkewMs: 5 * 60_000,
} as const

/** Postgres cannot store NUL or unpaired surrogates; both become U+FFFD. */
export function storable<T>(value: T): T {
  if (typeof value === "string") return value.replace(/\u0000|\p{Surrogate}/gu, "\ufffd") as T
  if (Array.isArray(value)) return value.map(storable) as T
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, storable(v)])) as T
  return value
}

const prId = z.string().min(1).max(300)
/** Repository-relative only, so a local absolute path cannot be synced as a key. */
const repoPath = z.string().min(1).max(1000).refine((p) => !/^([/\\~]|[A-Za-z]:)/.test(p) && !p.split("/").includes(".."), "must be a path inside the repository")
const chunkKey = z.string().max(20).regex(/^\d*$/)
const id = z.string().min(1).max(100)
const updatedAt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
/** The `seq` of the stored version this change was edited from. */
const base = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
const httpsUrl = z.url({ protocol: /^https$/ }).max(500)
const stamp = updatedAt.optional()

/** Fields that are edited separately, each with its own time in `data.at`. A time without a value means cleared. */
export const FIELDS = { pr: ["contextComment", "submittedReview"], fileState: ["reviewed", "verdict", "progress"] } as const

const stamped = (fields: readonly string[]) => (data: { at: Record<string, number | undefined> } & Record<string, unknown>, ctx: z.RefinementCtx) => {
  for (const f of fields) {
    // `reviewed` has no cleared state, so its time needs a value too.
    if (data.at[f] === undefined ? data[f] !== undefined : f === "reviewed" && data[f] === undefined) {
      ctx.addIssue({ code: "custom", path: ["at", f], message: "a field and its time go together" })
    }
  }
}

/** The PR record without what is local to one Mac: directory, sessions, autopilot position, model. */
const prData = z.strictObject({
  url: httpsUrl,
  owner: z.string().max(100),
  repo: z.string().max(100),
  number: z.number().int().positive(),
  agent: agentKind,
  branch: z.string().max(300).optional(),
  createdAt: z.number(),
  contextComment: z.strictObject({ id: z.number(), url: httpsUrl, at: z.number(), resolved: z.boolean() }).optional(),
  submittedReview: z.strictObject({ event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT", "CONTEXT"]), at: z.number(), headSha: z.string().max(64).optional() }).optional(),
  at: z.strictObject({ contextComment: stamp, submittedReview: stamp }).default({}),
}).superRefine(stamped(FIELDS.pr))

/** No `current` chunk: the reading position is not synced. */
const fileStateData = z.strictObject({
  reviewed: z.boolean().optional(),
  verdict: verdict.strict().optional(),
  progress: z.strictObject({ reviewed: z.array(z.number().int()).max(10_000), total: z.number().int() }).optional(),
  at: z.strictObject({ reviewed: stamp, verdict: stamp, progress: stamp }),
}).superRefine(stamped(FIELDS.fileState))

const live = { updatedAt, deleted: z.literal(false) }
const gone = { updatedAt, deleted: z.literal(true) }
const prKey = { kind: z.literal("pr"), prId, base }
const fileKey = { kind: z.literal("fileState"), prId, path: repoPath, base }
const briefKey = { kind: z.literal("brief"), prId, path: repoPath, chunkKey, base }
const chatKey = { kind: z.literal("chatMessage"), prId, id }

const briefLive = z.strictObject({ ...briefKey, ...live, data: brief.strict() }).refine(
  (c) => c.data.path === c.path && String(c.data.chunkIndex ?? "") === c.chunkKey, { path: ["data"], message: "data does not match its key" })
// Chat is append-only: there is no chat tombstone. Deleting the PR removes its messages.
const chatLive = z.strictObject({ ...chatKey, ...live, data: chatMessage.strict().extend({ status: z.enum(["done", "stopped", "error"]) }) }).refine(
  (c) => c.data.id === c.id && c.data.prId === c.prId, { path: ["data"], message: "data does not match its key" })

const SHAPES = {
  pr: { live: z.strictObject({ ...prKey, ...live, data: prData }), gone: z.strictObject({ ...prKey, ...gone }) },
  fileState: { live: z.strictObject({ ...fileKey, ...live, data: fileStateData }), gone: z.strictObject({ ...fileKey, ...gone }) },
  brief: { live: briefLive, gone: z.strictObject({ ...briefKey, ...gone }) },
  chatMessage: { live: chatLive, gone: undefined },
}
type Shapes = typeof SHAPES
export type Change = z.infer<Shapes[keyof Shapes]["live"] | Exclude<Shapes[keyof Shapes]["gone"], undefined>>

export type Rejection = "invalid" | "too_large" | "future_date" | "pr_id_taken" | "item_limit" | "quota"
export type Parsed = { change: Change } | { reason: Rejection; fields?: string[] }

/** One item of a push. A bad one is reported and the rest are still stored. */
export function parseChange(raw: unknown, now: number): Parsed {
  try {
    return parse(raw, now)
  } catch (err) {
    // Nested so deeply that walking it overflows the stack.
    if (err instanceof RangeError) return { reason: "invalid" }
    throw err
  }
}

function parse(raw: unknown, now: number): Parsed {
  const value = storable(raw) as { kind?: unknown; deleted?: unknown } | null
  const kind = String(value?.kind)
  const shape = Object.hasOwn(SHAPES, kind) ? SHAPES[kind as keyof Shapes][value?.deleted === true ? "gone" : "live"] : undefined
  if (!shape) return { reason: "invalid", fields: ["kind"] }
  const res = shape.safeParse(value)
  // Field names only: the values could be review text.
  if (!res.success) return { reason: "invalid", fields: [...new Set(res.error.issues.slice(0, 10).map((i) => i.path.join(".")))] }
  const change = res.data as Change
  const bytes = (s: string) => new TextEncoder().encode(s).byteLength
  if (bytes(change.prId + ("path" in change ? change.path : "")) > LIMITS.keyBytes) return { reason: "invalid", fields: ["path"] }
  if (!change.deleted && bytes(JSON.stringify(change.data)) > LIMITS.itemBytes) return { reason: "too_large" }
  const times = [change.updatedAt, ...(!change.deleted && "at" in change.data ? Object.values(change.data.at) : [])]
  if (times.some((t) => t !== undefined && t > now + LIMITS.clockSkewMs)) return { reason: "future_date" }
  return { change }
}

/** `seq`, or `seq.purged` part way through a full pull. Clients send back what they were given. */
const cursor = z.string().regex(/^\d{1,15}(\.\d{1,15})?$/).transform((v) => {
  const [seq, mark] = v.split(".").map(Number)
  return { seq: seq!, mark }
})
export type Cursor = z.output<typeof cursor>

export const pushRequest = z.strictObject({ accountId: z.uuid(), cursor, changes: z.array(z.unknown()).min(1).max(LIMITS.pushChanges) })
export const pullQuery = z.strictObject({
  accountId: z.uuid(),
  cursor: cursor.prefault("0"),
  limit: z.string().regex(/^\d{1,3}$/).optional().transform((v) => Math.min(Math.max(Number(v ?? LIMITS.pullDefault), 1), LIMITS.pullMax)),
})
export const contextRequest = z.strictObject({
  accountId: z.uuid(),
  prId: prId.transform((v) => storable(v)),
  /** The review context. Its own format is validated by whoever imports it. */
  context: z.record(z.string(), z.unknown()),
  expiresInDays: z.number().int().min(1).max(LIMITS.linkDaysMax).default(LIMITS.linkDaysDefault),
})
