/**
 * Gathers what goes into the context comment, redacts it as whole strings, and only then
 * shortens it: clipping first could cut a secret into a piece no rule recognizes.
 */
import { createHash } from "node:crypto"
import { AppError, diffLines, placeRange, type Brief, type ChatMessage, type ContextPreview, type FileTouch } from "@meatfirewall/shared"
import type { PublishDeps } from "./deps.ts"
import {
  BODY_LIMIT,
  clean,
  clip,
  renderContextComment,
  unescapeInline,
  type ContextEdit,
  type ContextFile,
  type ReviewContext,
} from "./format.ts"
import { storedContext } from "./import.ts"
import { lineSpan, scrubFor } from "./plan.ts"
import { Redactor, secretId } from "./secrets.ts"
import { writtenFor, writtenKey } from "../review/written.ts"
import { stepRanges } from "./steps.ts"
import type { FileView, Snapshot } from "./snapshot.ts"

/** Limits applied after redaction. */
const LIMITS = { title: 300, ask: 600, prompt: 400, rationale: 400, change: 800, note: 4000, q: 500, a: 2500, text: 4000, short: 300 }

interface Draft {
  context: ReviewContext
  envEdits: Set<ContextEdit>
}

/** v1 steps point at a hunk, or at a chunk of a large file. */
function briefFields(deps: PublishDeps, view: FileView, brief: Brief): Partial<ContextFile> {
  if (brief.lowTouch) return { lowTouch: true }
  if (brief.error || brief.diffHash !== view.hash) return {}
  const spans = stepRanges(deps.diff, view.file, view.diff)
  const notes = new Map<number, string[]>()
  for (const step of brief.steps) {
    const row = step.rows[0]![0]
    const index = spans.findIndex((ranges) => ranges.some(([from, to]) => row >= from && row < to))
    const at = Math.max(index, 0)
    notes.set(at, [...(notes.get(at) ?? []), step.note])
  }
  return {
    severity: brief.severity,
    title: brief.title,
    what: brief.what,
    why: brief.why,
    intent: brief.intent,
    concerns: [...brief.concerns],
    steps: [...notes].sort((a, b) => a[0] - b[0]).map(([index, n]) => ({ index, note: n.join(" ") })),
    stepCount: spans.length,
    stepsV2: brief.steps.map((s) => ({ title: s.title, note: s.note, rows: s.rows.map((r) => [r[0], r[1]] as [number, number]) })),
    ...(brief.chunkTitles ? { chunkTitles: [...brief.chunkTitles] } : {}),
  }
}

const isEnvFile = (path: string) => /(^|\/)\.env(\.(?!(example|sample|template)$)[\w.-]+)?$|\.(pem|p12|pfx|key)$/i.test(path)

function pairs(messages: ChatMessage[]): ReviewContext["qa"] {
  const ordered = [...messages].sort((a, b) => a.createdAt - b.createdAt)
  const out: ReviewContext["qa"] = []
  /** Withdrawn, or still waiting its turn: never asked, so it has no answer and ends none. */
  const unasked = (m: ChatMessage) => m.role === "user" && (m.status === "stopped" || m.status === "queued")
  ordered.forEach((m, i) => {
    if (m.role !== "user" || unasked(m)) return
    const answer = ordered.slice(i + 1).find((x) => x.path === m.path && !unasked(x))
    if (answer?.role !== "assistant" || !answer.text || (answer.status !== "done" && answer.status !== "stopped")) return
    out.push({ path: m.path || undefined, q: m.text, a: answer.text })
  })
  return out
}

/**
 * Text cached or published by an earlier version was cut before anything looked for secrets, so the
 * last token of whatever was cut is dropped.
 */
const uncut = (text: string | undefined) => (text?.endsWith("…") ? text.replace(/\S+…$/, "…") : text)

function uncutChange(change: string | undefined): string | undefined {
  if (!change || change.endsWith("…")) return uncut(change)
  // A written file kept its first 300 characters, and each side of an edit its first 450, unmarked.
  const written = /^(\(wrote \d+ lines\)\n)([\s\S]{300,})$/.exec(change)
  if (written) return written[1] + written[2]!.replace(/\S+$/, "")
  return change.replace(/^([-+]) .*(?:\n\1 .*)*/gm, (side) =>
    side.replace(/^[-+] /gm, "").length >= 450 ? side.replace(/\S+$/, "") : side,
  )
}

const uncutEdit = (e: ContextEdit): ContextEdit => ({
  ...e,
  prompt: uncut(e.prompt),
  rationale: uncut(e.rationale),
  change: uncutChange(e.change),
})

async function draft(deps: PublishDeps, s: Snapshot, note: string | undefined): Promise<Draft> {
  const files = s.files.map((v) => v.file)
  const [map, transcripts] = await Promise.all([deps.sessions.fileMap(s.pr, files), deps.sessions.transcripts(s.pr)])
  const remote = storedContext(deps.store, s.pr.id)?.context
  const briefs = new Map(deps.store.listBriefs(s.pr.id).map((b) => [b.path, b]))
  const envEdits = new Set<ContextEdit>()
  const comments = deps.store.listLineComments(s.pr.id)

  const context: ReviewContext = {
    v: 1,
    tool: "meatfirewall",
    pr: s.pr.url,
    title: s.details.title,
    head: s.details.headRef,
    base: s.details.baseRef,
    createdAt: 0,
    by: s.viewer,
    model: s.pr.reviewModel?.modelId ?? [...briefs.values()].find((b) => b.model)?.model,
    ...(note?.trim() ? { note: note.trim() } : {}),
    sessions: [],
    files: {},
    qa: pairs(deps.store.listMessages(s.pr.id)),
  }

  for (const t of transcripts) {
    // Only sessions that changed this PR: others may be about unrelated work.
    const edited = map.sessionHits[`${t.ref.agent}:${t.ref.sessionId}`] ?? 0
    if (edited === 0) continue
    context.sessions.push({
      agent: t.ref.agent,
      id: t.ref.sessionId,
      asks: t.messages
        .filter((m) => m.role === "user")
        .slice(0, 6)
        .map((m) => m.text),
      editedFiles: edited,
    })
  }
  if (context.sessions.length === 0 && remote) context.sessions = remote.sessions.map((s) => ({ ...s, asks: s.asks.map((a) => uncut(a)!) }))

  if (context.sessions.length === 0) {
    const key = writtenKey({ details: s.details, files: [], diffs: {} })
    const inferred = writtenFor(deps.store, s.pr, key)
    if (inferred) context.inferred = { key, context: { ...inferred, sharedBy: undefined } }
  }

  const entries = s.files.map((view): [string, ContextFile] => {
    const path = view.file.path
    const brief = briefs.get(path)
    const entry: ContextFile = { hash: view.hash, ...(brief ? briefFields(deps, view, brief) : {}) }
    const links = Object.hasOwn(map.byFile, path) ? map.byFile[path]! : []
    let edits = links.flatMap((link) =>
      link.touches.map((t: FileTouch): ContextEdit => ({
        s: link.sessionId.slice(0, 8),
        op: t.op,
        prompt: t.prompt,
        rationale: t.rationale,
        change: t.change,
      })),
    )
    if (edits.length === 0 && remote && Object.hasOwn(remote.files, path)) edits = structuredClone(remote.files[path]!.edits ?? [])
    edits = edits.slice(-12).map(uncutEdit)
    if (edits.length) entry.edits = edits
    if (isEnvFile(path)) edits.forEach((e) => envEdits.add(e))
    if (view.verdict) {
      entry.verdict = view.verdict.verdict
      if (view.verdict.note) entry.note = view.verdict.note
    }
    const said = comments.filter((c) => c.path === path)
    if (said.length) {
      const lines = diffLines(view.diff ?? "")
      entry.comments = said.map((c) => ({
        side: c.side,
        ...lineSpan(placeRange(lines, c), c),
        ...(isEnvFile(path) ? {} : { quote: c.quote }),
        body: c.body,
      }))
    }
    return [path, entry]
  })
  context.files = Object.fromEntries(entries)
  return { context, envEdits }
}

/** For the next reviewer: what the model worked out, and nothing the person said or decided. */
const inferredDraft = (s: Snapshot, inferred: NonNullable<ReviewContext["inferred"]>): Draft => ({
  context: {
    v: 1,
    tool: "meatfirewall",
    pr: s.pr.url,
    createdAt: 0,
    by: s.viewer,
    sessions: [],
    files: {},
    qa: [],
    inferred: structuredClone(inferred),
  },
  envEdits: new Set(),
})

type Transform = (value: string, where: string) => string

/** Applies `f` to every free-text string of the context. When `mutate` is false, visits read-only without copying. */
function mapStrings({ context: c }: Draft, f: Transform, path: Transform, mutate = true): void {
  const opt = <T extends object, K extends keyof T>(o: T, k: K, where: string) => {
    if (typeof o[k] !== "string") return
    const next = f(o[k], where)
    if (mutate) o[k] = next as T[K]
  }
  opt(c, "title", "PR title")
  opt(c, "head", "branch name")
  opt(c, "base", "branch name")
  opt(c, "model", "model name")
  opt(c, "note", "your summary")
  const w = c.inferred?.context
  if (w) {
    const where = "what the model worked out"
    opt(w, "summary", where)
    opt(w, "model", "model name")
    for (const g of w.goals) {
      opt(g, "text", where)
      opt(g, "from", where)
    }
    for (const k of ["unannounced", "unsupported", "questions"] as const) {
      const next = w[k].map((x) => f(x, where))
      if (mutate) w[k] = next
    }
    const order = w.order?.map((p) => path(p, "file path"))
    if (mutate && order) w.order = order
    for (const k of ["files", "skip"] as const) {
      const next = w[k] && Object.fromEntries(Object.entries(w[k]).map(([p, said]) => [path(p, "file path"), f(said, where)]))
      if (mutate && next) w[k] = next
    }
  }
  for (const s of c.sessions) {
    opt(s, "agent", "session agent")
    const id = f(s.id, "session id")
    if (mutate) s.id = id
    const label = `request in session ${s.id.slice(0, 8)}`
    if (mutate) s.asks = s.asks.map((a) => f(a, label))
    else for (const a of s.asks) f(a, label)
  }
  const files: [string, ContextFile][] | undefined = mutate ? [] : undefined
  for (const [p, file] of Object.entries(c.files)) {
    const where = (what: string) => `${what} of ${p}`
    opt(file, "title", where("brief"))
    opt(file, "what", where("brief"))
    opt(file, "why", where("brief"))
    opt(file, "note", where("verdict note"))
    if (file.concerns) {
      if (mutate) file.concerns = file.concerns.map((x) => f(x, where("brief")))
      else for (const x of file.concerns) f(x, where("brief"))
    }
    if (file.chunkTitles) {
      if (mutate) file.chunkTitles = file.chunkTitles.map((x) => f(x, where("brief")))
      else for (const x of file.chunkTitles) f(x, where("brief"))
    }
    for (const step of file.steps ?? []) opt(step, "note", where("walkthrough"))
    for (const step of file.stepsV2 ?? []) {
      opt(step, "title", where("walkthrough"))
      opt(step, "note", where("walkthrough"))
    }
    for (const e of file.edits ?? []) {
      opt(e, "s", where("session id"))
      opt(e, "op", where("edit kind"))
      opt(e, "prompt", where("prompt"))
      opt(e, "rationale", where("agent explanation"))
      opt(e, "change", where("code change"))
    }
    for (const x of file.comments ?? []) {
      opt(x, "quote", where("commented line"))
      opt(x, "body", where("comment"))
    }
    const nextPath = path(p, "file path")
    files?.push([nextPath, file])
  }
  if (files) c.files = Object.fromEntries(files)
  for (const q of c.qa) {
    opt(q, "q", "your question to the reviewer")
    opt(q, "a", "reviewer answer")
    if (q.path) {
      const nextPath = path(q.path, "file path")
      if (mutate) q.path = nextPath
    }
  }
}

const cut = (s: string | undefined, n: number) => (s === undefined ? undefined : clip(s, n) || undefined)

/** Clips every field. JSON drops the undefined ones. */
function shorten(c: ReviewContext): void {
  c.title = cut(c.title, LIMITS.title)
  c.head = cut(c.head, LIMITS.short)
  c.base = cut(c.base, LIMITS.short)
  c.note = cut(c.note, LIMITS.note)
  for (const s of c.sessions) s.asks = s.asks.slice(0, 6).map((a) => clip(a, LIMITS.ask))
  for (const f of Object.values(c.files)) {
    for (const k of ["title", "what", "why", "note"] as const)
      if (f[k] !== undefined) f[k] = clip(f[k], k === "title" ? LIMITS.title : LIMITS.text)
    if (f.concerns) f.concerns = f.concerns.slice(0, 8).map((x) => clip(x, LIMITS.text))
    // A cut quote would match no line; without one the line number stands.
    f.comments = f.comments?.slice(0, 200).map(({ quote, ...x }) => ({
      ...x,
      body: clip(x.body, LIMITS.text),
      ...(quote !== undefined && quote.length <= 1000 ? { quote } : {}),
    }))
    for (const e of f.edits ?? []) {
      e.prompt = cut(e.prompt, LIMITS.prompt)
      e.rationale = cut(e.rationale, LIMITS.rationale)
      e.change = cut(e.change, LIMITS.change)
    }
  }
  c.qa = c.qa.map((q) => ({ path: q.path, q: clip(q.q, LIMITS.q), a: clip(q.a, LIMITS.a) }))
}

/** The body carries its time of writing, so the hash does too: publishing rebuilds it from that. */
export const previewHash = (createdAt: number, body: string, comments: ContextPreview["comments"]): string =>
  `${createdAt}.${createHash("sha256")
    .update(comments.length ? JSON.stringify([body, comments]) : body)
    .digest("hex")}`

export interface Composed {
  /** Without the comments on lines, which are planned apart from the text. */
  preview: Omit<ContextPreview, "comments" | "previewHash">
  /** Identifies the content apart from its timestamp, so publishing can reuse the previewed one. */
  signature: string
  createdAt: number
}

export async function compose(
  deps: PublishDeps,
  s: Snapshot,
  opts: {
    note?: string
    /** Only this, for the next reviewer. */ inferred?: ReviewContext["inferred"]
    keepSecrets?: string[]
    updatesExisting: boolean
    createdAt: (signature: string) => number
  },
): Promise<Composed> {
  const base = opts.inferred ? inferredDraft(s, opts.inferred) : await draft(deps, s, opts.note)
  const signature = secretId(JSON.stringify(base.context))
  const createdAt = opts.createdAt(signature)
  base.context.createdAt = createdAt
  // Known PR commit/file SHAs and session IDs are not secrets.
  const known = new Set<string>(
    [
      s.headSha,
      s.details.baseSha,
      ...s.files.flatMap((f) => [f.file.sha, f.hash]),
      ...s.pr.sessions.map((x) => x.sessionId),
      ...base.context.sessions.map((x) => x.id),
    ]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.toLowerCase()),
  )
  const redactor = new Redactor(new Set(opts.keepSecrets ?? []), known)

  // A change to a .env or key file is secret as a whole.
  for (const e of base.envEdits)
    if (e.change) e.change = redactor.redactWhole(e.change, "secret file content", "code change of a .env or key file")
  const scan: Transform = (text, where) => (redactor.scan({ where, text }), text)
  mapStrings(base, scan, scan, false)

  const scrub = scrubFor(deps, s)
  const protect: Transform = (text) => scrub(clean(redactor.redact(text)))
  mapStrings(base, protect, (p) => clean(redactor.redact(p)))
  shorten(base.context)

  // Check the finished text too: shortening and assembly must not have left anything behind.
  for (let pass = 0; ; pass++) {
    const rendered = renderContextComment(base.context, BODY_LIMIT, Boolean(opts.inferred))
    const readable = unescapeInline(rendered.body.slice(0, rendered.body.indexOf("<details>")))
    const strings: string[] = [readable]
    mapStrings(
      { context: rendered.context, envEdits: new Set() },
      (t) => (strings.push(t), t),
      (t) => (strings.push(t), t),
      false,
    )
    const left = strings.flatMap((t) => redactor.leftovers(t))
    if (!left.length) return { preview: toPreview(rendered, redactor, opts.updatesExisting), signature, createdAt }
    if (pass === 2) throw new AppError("internal", "A secret could not be removed from the review context, so nothing was published")
    for (const l of left) redactor.scan(l)
    mapStrings(
      base,
      (t) => redactor.redact(t),
      (t) => redactor.redact(t),
    )
  }
}

function toPreview(r: ReturnType<typeof renderContextComment>, redactor: Redactor, updatesExisting: boolean): Composed["preview"] {
  const c = r.context
  const entries = Object.values(c.files)
  return {
    body: r.body,
    chars: r.body.length,
    limit: BODY_LIMIT,
    dropped: r.dropped,
    counts: {
      sessions: c.sessions.length,
      prompts: c.sessions.reduce((n, s) => n + s.asks.length, 0),
      briefs: entries.filter((f) => f.severity !== undefined).length,
      edits: entries.reduce((n, f) => n + (f.edits?.length ?? 0), 0),
      verdicts: entries.filter((f) => f.verdict).length,
      qa: c.qa.length,
    },
    ...(c.inferred ? { inferred: true } : {}),
    secrets: redactor.findings(),
    updatesExisting,
  }
}
