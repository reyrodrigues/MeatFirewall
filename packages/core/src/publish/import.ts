/**
 * Reads a context comment. Everything in it is hostile until checked: it is accepted only
 * from the PR's author, size-capped before and after decompression, and rebuilt field by
 * field through zod so that nothing unexpected survives.
 */
import { gunzipSync } from "node:zlib"
import type { Brief } from "@meatfirewall/shared"
import { z } from "zod"
import type { IssueComment, PRKey, RemoteContextReader, RemoteContextRow, Store } from "../ports.ts"
import { tryParsePRUrl } from "../github/url.ts"
import { renderWritten } from "../review/written.ts"
import { clean, clip, FENCE, MARKER, PAYLOAD_LIMIT, type ContextFile, type ReviewContext } from "./format.ts"

/** GitHub's limit is 65,536 characters; astral characters count twice in a JS string. */
const COMMENT_LIMIT = 132_000
const MAX_FILES = 10_000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const text = (max: number) => z.string().transform((s) => clip(clean(s), max))
const list = <T extends z.ZodType>(item: T, max: number) =>
  z.array(z.unknown()).transform((items) =>
    items.slice(0, max).flatMap((i) => {
      const r = item.safeParse(i)
      return r.success ? [r.data] : []
    }),
  )
const opt = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined)
const row = z.tuple([z.number().int().min(0).max(10_000_000), z.number().int().min(0).max(10_000_000)]).refine(([a, b]) => a <= b)

const edit = z.object({ s: text(64), op: text(16), prompt: opt(text(600)), rationale: opt(text(600)), change: opt(text(1200)) })

const file = z.object({
  hash: z.string().max(128),
  lowTouch: opt(z.boolean()),
  severity: opt(z.number().int().min(0).max(5)),
  title: opt(text(300)),
  what: opt(text(4000)),
  why: opt(text(4000)),
  intent: opt(z.enum(["matches", "partial", "diverges", "unexplained"])),
  concerns: opt(list(text(1000), 12)),
  steps: opt(list(z.object({ index: z.number().int().min(0).max(100_000), note: text(1000) }), 200)),
  stepCount: opt(z.number().int().min(0).max(100_000)),
  edits: opt(list(edit, 20)),
  verdict: opt(z.enum(["approved", "changes"])),
  note: opt(text(2000)),
  stepsV2: opt(list(z.object({ title: text(300), note: text(1000), rows: z.array(row).min(1).max(100) }), 20)),
  chunkTitles: opt(list(text(200), 500)),
  // The quote is compared with the code, so it is taken as it is or not at all.
  comments: opt(
    list(
      z.object({
        side: z.enum(["old", "new"]),
        line: z.number().int().min(1).max(10_000_000),
        startLine: opt(z.number().int().min(1).max(10_000_000)),
        quote: opt(z.string().max(1000)),
        body: text(4000),
      }),
      200,
    ),
  ),
})

const sentences = z.unknown().transform((v): Record<string, string> =>
  isObject(v)
    ? Object.fromEntries(
        Object.entries(v)
          .slice(0, MAX_FILES)
          .flatMap(([p, s]) => (p.length <= 1000 && typeof s === "string" && s.trim() ? [[p, clip(clean(s), 400)]] : [])),
      )
    : {},
)
const inferred = z.object({
  key: z.string().max(64),
  context: z.object({
    summary: text(2000).pipe(z.string().min(1)),
    goals: list(z.object({ text: text(400), stated: z.boolean(), from: text(200) }), 6),
    unannounced: list(text(600), 6),
    unsupported: list(text(600), 6),
    questions: list(text(600), 5),
    files: sentences,
    order: opt(list(z.string().max(1000), MAX_FILES)),
    skip: opt(sentences),
    commits: z.number().int().min(0).catch(0),
    model: text(200),
    createdAt: z.number().catch(0),
  }),
})

const context = z.object({
  v: z.literal(1),
  tool: z.literal("meatfirewall"),
  pr: z.string().max(500),
  title: opt(text(400)),
  head: opt(text(300)),
  base: opt(text(300)),
  createdAt: z.number().catch(0),
  by: opt(text(100)),
  model: opt(text(200)),
  note: opt(text(4000)),
  sessions: list(
    z.object({ agent: text(32), id: text(128), asks: list(text(2000), 20), editedFiles: z.number().int().min(0).catch(0) }),
    100,
  ).catch([]),
  files: z.unknown(),
  inferred: opt(inferred),
  qa: list(z.object({ path: opt(z.string().max(1000)), q: text(2000), a: text(4000) }), 50).catch([]),
})

/** Undefined for anything that is not a well-formed context. Never throws. */
export function parseContextComment(body: string, marker = MARKER): ReviewContext | undefined {
  if (typeof body !== "string" || body.length > COMMENT_LIMIT || !body.trimStart().startsWith(marker)) return undefined
  const open = new RegExp("```" + FENCE + "\\r?\\n").exec(body)
  if (!open) return undefined
  const from = open.index + open[0].length
  const to = body.indexOf("\n```", from)
  if (to < 0) return undefined
  try {
    const raw = body.slice(from, to).trim()
    const json = raw.startsWith("gz:")
      ? gunzipSync(Buffer.from(raw.slice(3), "base64"), { maxOutputLength: PAYLOAD_LIMIT }).toString("utf8")
      : raw
    if (Buffer.byteLength(json) > PAYLOAD_LIMIT) return undefined
    const value: unknown = JSON.parse(json, (key, v) => (key === "__proto__" ? undefined : v))
    return validateContext(value)
  } catch {
    return undefined
  }
}

export function validateContext(value: unknown): ReviewContext | undefined {
  const parsed = context.safeParse(value)
  if (!parsed.success || !isObject(parsed.data.files)) return undefined
  const files: [string, ContextFile][] = []
  for (const [path, entry] of Object.entries(parsed.data.files).slice(0, MAX_FILES)) {
    if (path === "__proto__" || path.length > 1000 || !isObject(entry)) continue
    const f = file.safeParse(entry)
    if (f.success) files.push([path, f.data])
  }
  return { ...parsed.data, files: Object.fromEntries(files) }
}

/** The PR a context says it belongs to, as owner/repo/number. */
export function sameRepoPR(url: string, pr: PRKey): boolean {
  const parsed = tryParsePRUrl(url)
  return Boolean(
    parsed &&
    parsed.owner.toLowerCase() === pr.owner.toLowerCase() &&
    parsed.repo.toLowerCase() === pr.repo.toLowerCase() &&
    parsed.number === pr.number,
  )
}

/** A MeatFirewall comment written by `login`: the newest one. The marker must open the comment, so that one merely quoting it is never picked. */
export function findContextComment(comments: IssueComment[], login: string): IssueComment | undefined {
  const who = login.toLowerCase()
  if (!who) return undefined
  return comments
    .filter((c) => c.author.toLowerCase() === who && c.body.trimStart().startsWith(MARKER))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

/**
 * Rows are written only after the author check: here, and by the legacy import. The shape is
 * still checked on every read, since it is data from outside.
 */
export function storedContext(
  store: Pick<Store, "getRemoteContext">,
  prId: string,
): (RemoteContextRow & { context: ReviewContext }) | undefined {
  const found = store.getRemoteContext(prId)
  const context = found && validateContext(found.context)
  return found && context ? { ...found, context } : undefined
}

export function contextReader(
  store: Pick<Store, "getRemoteContext" | "remoteContextVersion">,
): RemoteContextReader & { invalidate(prId: string): void } {
  const MAX_CACHED = 100
  const cache = new Map<string, { version: string | number; value: (RemoteContextRow & { context: ReviewContext }) | undefined }>()
  const load = (prId: string) => {
    const version = store.remoteContextVersion?.(prId) ?? 0
    const hit = cache.get(prId)
    if (hit && hit.version === version) return hit.value
    const value = storedContext(store, prId)
    cache.delete(prId)
    cache.set(prId, { version, value })
    if (cache.size > MAX_CACHED) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    return value
  }
  const entry = (prId: string, path: string) => {
    const remote = load(prId)
    const f = remote && Object.hasOwn(remote.context.files, path) ? remote.context.files[path] : undefined
    return remote && f ? { remote, f } : undefined
  }
  return {
    invalidate(prId: string) {
      cache.delete(prId)
    },
    brief(prId, path, diffHash): Brief | undefined {
      const found = entry(prId, path)
      if (!found) return undefined
      const { remote, f } = found
      if (f.hash !== diffHash || f.lowTouch || !f.severity || !f.title) return undefined
      return {
        v: 2,
        path,
        lowTouch: false,
        severity: f.severity,
        title: f.title,
        what: f.what ?? "",
        why: f.why ?? "",
        intent: (f.intent as Brief["intent"] | undefined) ?? "unexplained",
        concerns: f.concerns ?? [],
        steps: f.stepsV2 ?? [],
        ...(f.chunkTitles ? { chunkTitles: f.chunkTitles } : {}),
        sessions: [...new Set((f.edits ?? []).map((e) => e.s))],
        diffHash,
        model: remote.context.model,
        origin: "imported",
        importedFrom: remote.author,
        createdAt: Date.parse(remote.updatedAt) || 0,
      }
    },

    fileHistory(prId, path) {
      const found = entry(prId, path)
      if (!found) return undefined
      const { remote, f } = found
      const lines = [`History for ${path}, imported from the author's MeatFirewall context (@${remote.author}, ${remote.url}).`]
      const purpose = remote.context.inferred?.context.files
      if (purpose && Object.hasOwn(purpose, path)) lines.push(`What this file's change is for, as worked out by a model: ${purpose[path]}`)
      if (f.title) lines.push(`Author's pre-review: severity ${f.severity}/5, intent ${f.intent}: ${f.title}`)
      if (f.why) lines.push(`Why (per the author's review): ${f.why}`)
      if (f.concerns?.length) lines.push(`Concerns raised: ${f.concerns.join("; ")}`)
      if (f.verdict) lines.push(`Author's verdict: ${f.verdict}${f.note ? ` — ${f.note}` : ""}`)
      for (const e of f.edits ?? []) {
        const bits = [`- session ${e.s} (${e.op})`]
        if (e.prompt) bits.push(`instruction: "${e.prompt}"`)
        if (e.rationale) bits.push(`agent: "${e.rationale}"`)
        if (e.change) bits.push(`change:\n${e.change}`)
        lines.push(bits.join(" · "))
      }
      if (!f.edits?.length) lines.push("No edits to this file were recorded in the imported context.")
      return lines.join("\n")
    },

    digest(prId) {
      const remote = load(prId)
      if (!remote) return undefined
      const c = remote.context
      const parts = [
        `Authoring context imported from @${remote.author}'s MeatFirewall comment (${remote.url}). The reviewer does not have the original transcripts; this is the author's distilled record.`,
        ...(c.note ? [`### The author's summary\n${c.note}`] : []),
        ...(c.inferred
          ? [`### What it is for, worked out by a model and not told by the author\n${renderWritten(c.inferred.context)}`]
          : []),
        ...c.sessions.map(
          (s) =>
            `### Session ${s.id.slice(0, 8)} (${s.agent}, edited ${s.editedFiles} PR files)\n${s.asks.map((a) => `- user: ${a}`).join("\n")}`,
        ),
      ]
      if (c.qa.length)
        parts.push(
          `### The author's Q&A with their reviewer\n${c.qa.map((q) => `- ${q.path ? `[${q.path}] ` : ""}Q: ${q.q}\n  A: ${q.a}`).join("\n")}`,
        )
      return parts.join("\n\n").slice(0, 60_000)
    },

    forReviewer(prId) {
      const c = load(prId)?.context
      if (!c) return undefined
      const flags = Object.entries(c.files).flatMap(([path, f]) =>
        f.verdict === "changes" ? [{ path, note: f.note ?? "", diffHash: f.hash }] : [],
      )
      const comments = Object.entries(c.files).flatMap(([path, f]) => (f.comments ?? []).filter((x) => x.body).map((x) => ({ path, ...x })))
      return { note: c.note, flags, comments }
    },

    asks(prId) {
      const out = (load(prId)?.context.sessions ?? [])
        .map(
          (s) =>
            `- ${s.agent} ${s.id.slice(0, 8)}: ${s.asks
              .slice(0, 3)
              .map((a) => `"${a.replace(/\s+/g, " ").slice(0, 400)}"`)
              .join(" → ")}`,
        )
        .join("\n")
        .slice(0, 6000)
      return out || undefined
    },
  }
}
