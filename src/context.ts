// Review context shared through the PR itself.
//
// A self-review can't approve on GitHub, so approving publishes one PR comment
// holding everything this tool learned: per-file briefs, the authoring history
// behind each edit, verdicts and the reviewer Q&A. Another reviewer's
// MeatFirewall imports it before reviewing, since they don't have the
// authoring transcripts locally.
import type { Plugin } from "@opencode/plugin"
import { gunzipSync, gzipSync } from "node:zlib"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { fetchDetails, fetchDiffByFile, fetchFiles, fileDiff, listIssueComments, type IssueComment } from "./github.ts"
import { cacheDir } from "./registry.ts"
import { buildFileMap, loadAllTranscripts } from "./filemap.ts"
import { diffHashFor, readPreReview, SEVERITY_LABELS } from "./prereview.ts"
import type { ChatMessage, PRRecord } from "./types.ts"

export const MARKER = "<!-- meatfirewall:context v1 -->"
const FENCE = "meatfirewall-context"
/** GitHub rejects comment bodies over 65,536 characters. */
const BODY_LIMIT = 64_000

export interface ContextEdit {
  /** Session id (first 8 characters). */
  s: string
  op: string
  prompt?: string
  rationale?: string
  change?: string
}

export interface ContextFile {
  /** Diff fingerprint: a reviewer reuses the brief only while the diff is unchanged. */
  hash: string
  lowTouch?: boolean
  severity?: number
  title?: string
  what?: string
  why?: string
  intent?: string
  concerns?: string[]
  steps?: { index: number; note: string }[]
  stepCount?: number
  edits?: ContextEdit[]
  verdict?: "approved" | "changes"
  note?: string
}

export interface ReviewContext {
  v: 1
  tool: "meatfirewall"
  pr: string
  title?: string
  head?: string
  base?: string
  createdAt: number
  by?: string
  model?: string
  /** The author's own summary, typed when approving. */
  note?: string
  sessions: { agent: string; id: string; asks: string[]; editedFiles: number }[]
  files: Record<string, ContextFile>
  qa: { path?: string; q: string; a: string }[]
}

const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+\n/g, "\n").trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// ---------------------------------------------------------------- build

export async function buildContext(
  ctx: Plugin.Context,
  pr: PRRecord,
  opts: { by?: string; chat?: ChatMessage[]; note?: string } = {},
): Promise<ReviewContext> {
  const [details, files, byFile, review] = await Promise.all([
    fetchDetails(pr).catch(() => undefined),
    fetchFiles(pr),
    fetchDiffByFile(pr).catch(() => ({}) as Record<string, string>),
    readPreReview(pr.id),
  ])
  const [map, transcripts] = await Promise.all([buildFileMap(ctx, pr, files).catch(() => undefined), loadAllTranscripts(ctx, pr).catch(() => [])])
  const remote = await readRemoteContext(pr.id)

  const out: ReviewContext = {
    v: 1,
    tool: "meatfirewall",
    pr: pr.url,
    title: details?.title,
    head: details?.headRef,
    base: details?.baseRef,
    createdAt: Date.now(),
    by: opts.by,
    model: review?.model,
    ...(opts.note?.trim() ? { note: clip(opts.note, 4000) } : {}),
    sessions: [],
    files: {},
    qa: [],
  }

  for (const t of transcripts) {
    const edited = map?.sessionHits[`${t.ref.agent}:${t.ref.sessionId}`] ?? 0
    if (map && edited === 0) continue
    out.sessions.push({
      agent: t.ref.agent,
      id: t.ref.sessionId,
      asks: t.messages
        .filter((m) => m.role === "user")
        .slice(0, 6)
        .map((m) => clip(m.text, 600)),
      editedFiles: edited,
    })
  }
  // Nothing captured locally (a reviewer re-publishing): carry the imported sessions forward.
  if (out.sessions.length === 0 && remote) out.sessions = remote.context.sessions

  for (const f of files) {
    const diff = fileDiff(f, byFile)
    const brief = review?.briefs[f.path]
    const entry: ContextFile = { hash: diffHashFor(f, diff) }
    if (brief) {
      if (brief.lowTouch) entry.lowTouch = true
      else if (!brief.error) {
        entry.severity = brief.severity
        entry.title = brief.title
        entry.what = brief.what
        entry.why = brief.why
        entry.intent = brief.intent
        entry.concerns = brief.concerns
        entry.steps = brief.steps
        entry.stepCount = brief.stepCount
      }
    }
    const links = map?.byFile[f.path] ?? []
    const edits: ContextEdit[] = []
    for (const link of links) {
      for (const t of link.touches) {
        edits.push({
          s: link.sessionId.slice(0, 8),
          op: t.op,
          prompt: clip(t.prompt, 400) || undefined,
          rationale: clip(t.rationale, 400) || undefined,
          change: clip(t.change, 800) || undefined,
        })
      }
    }
    if (edits.length) entry.edits = edits.slice(-12)
    else if (remote?.context.files[f.path]?.edits) entry.edits = remote.context.files[f.path].edits
    const verdict = pr.verdicts?.[f.path]
    if (verdict) {
      entry.verdict = verdict.verdict
      if (verdict.note) entry.note = verdict.note
    }
    out.files[f.path] = entry
  }

  // The reviewer conversation: each question with its answer.
  const chat = opts.chat ?? []
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i]
    if (m.role !== "user") continue
    const answer = chat.slice(i + 1).find((x) => x.role === "assistant")
    if (!answer?.text) continue
    out.qa.push({ path: m.path ?? undefined, q: clip(m.text, 500), a: clip(answer.text, 2500) })
  }
  return out
}

// ---------------------------------------------------------------- encode / decode

function payloadOf(c: ReviewContext): string {
  const json = JSON.stringify(c)
  return json.length < 40_000 ? json : `gz:${gzipSync(json, { level: 9 }).toString("base64")}`
}

function summaryOf(c: ReviewContext): string {
  const entries = Object.entries(c.files)
  const reviewed = entries.filter(([, f]) => !f.lowTouch)
  const counts = [5, 4, 3, 2, 1]
    .map((s) => [s, reviewed.filter(([, f]) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${SEVERITY_LABELS[s]}`)
    .join(", ")
  const rows = reviewed
    .sort((a, b) => (b[1].severity ?? 0) - (a[1].severity ?? 0))
    .slice(0, 40)
    .map(([p, f]) => `| \`${p}\` | ${f.severity ? SEVERITY_LABELS[f.severity] : "–"} | ${f.intent ?? "–"} | ${(f.title ?? "").replace(/\|/g, "\\|")} |`)
  return [
    MARKER,
    "## MeatFirewall review context",
    "",
    `Self-reviewed${c.by ? ` by @${c.by}` : ""}${c.model ? ` with \`${c.model}\`` : ""}: ${reviewed.length} file${reviewed.length === 1 ? "" : "s"} reviewed${counts ? ` (${counts})` : ""}, ${entries.length - reviewed.length} low-touch. ${c.sessions.length} authoring session${c.sessions.length === 1 ? "" : "s"}.`,
    "",
    ...(c.note ? [c.note.split("\n").map((l) => `> ${l}`).join("\n"), ""] : []),
    "Reviewers using MeatFirewall get the authoring history, per-file briefs and Q&A below automatically.",
    "",
    rows.length ? "| File | Severity | Intent | Summary |\n|---|---|---|---|\n" + rows.join("\n") : "",
  ]
    .filter((l) => l !== undefined)
    .join("\n")
}

/** The comment body: a readable summary, then the machine-readable context. Shrinks until it fits. */
export function renderContextComment(input: ReviewContext): string {
  const c: ReviewContext = JSON.parse(JSON.stringify(input))
  const shrinkers: ((c: ReviewContext) => void)[] = [
    (c) => Object.values(c.files).forEach((f) => f.edits?.forEach((e) => delete e.change)),
    (c) => (c.qa = c.qa.slice(-10).map((q) => ({ ...q, a: clip(q.a, 800) }))),
    (c) => Object.values(c.files).forEach((f) => f.edits && (f.edits = f.edits.slice(-4))),
    (c) => Object.values(c.files).forEach((f) => ((f.why = clip(f.why, 500)), (f.what = clip(f.what, 300)), delete f.steps)),
    (c) => (c.qa = []),
    (c) => Object.values(c.files).forEach((f) => delete f.edits),
    (c) => c.sessions.forEach((s) => (s.asks = s.asks.slice(0, 2).map((a) => clip(a, 200)))),
    (c) => Object.values(c.files).forEach((f) => ((f.why = clip(f.why, 160)), delete f.what, delete f.concerns, delete f.note)),
    (c) => Object.values(c.files).forEach((f) => (delete f.why, delete f.intent)),
    (c) => {
      // Low-touch files are cheap to re-derive.
      for (const [p, f] of Object.entries(c.files)) if (f.lowTouch) delete c.files[p]
    },
  ]
  const render = () =>
    `${summaryOf(c)}\n\n<details><summary>Machine-readable context (for MeatFirewall)</summary>\n\n\`\`\`${FENCE}\n${payloadOf(c)}\n\`\`\`\n\n</details>\n`
  let body = render()
  for (const shrink of shrinkers) {
    if (body.length <= BODY_LIMIT) break
    shrink(c)
    body = render()
  }
  // Still too big (thousands of files): keep the most severe files, never cut the payload mid-JSON.
  while (body.length > BODY_LIMIT && Object.keys(c.files).length > 0) {
    const ranked = Object.entries(c.files).sort((x, y) => (y[1].severity ?? 0) - (x[1].severity ?? 0))
    c.files = Object.fromEntries(ranked.slice(0, Math.floor(ranked.length * 0.8)))
    body = render()
  }
  return body
}

export function parseContextComment(body: string): ReviewContext | undefined {
  if (!body.includes(MARKER)) return undefined
  const m = body.match(new RegExp("```" + FENCE + "\\n([\\s\\S]*?)\\n```"))
  if (!m) return undefined
  try {
    const raw = m[1].trim()
    const json = raw.startsWith("gz:") ? gunzipSync(Buffer.from(raw.slice(3), "base64")).toString("utf8") : raw
    const c = JSON.parse(json) as ReviewContext
    return c?.tool === "meatfirewall" && c.v === 1 ? c : undefined
  } catch {
    return undefined
  }
}

/** The newest comment carrying MeatFirewall context. */
export function findContextComment(comments: IssueComment[], author?: string): IssueComment | undefined {
  return comments
    .filter((c) => c.body.includes(MARKER) && (!author || c.author.toLowerCase() === author.toLowerCase()))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

// ---------------------------------------------------------------- imported context

export interface RemoteContext {
  url: string
  author: string
  updatedAt: string
  context: ReviewContext
}

const remoteFile = (prId: string) => path.join(cacheDir(prId), "remote-context.json")

export async function readRemoteContext(prId: string): Promise<RemoteContext | undefined> {
  try {
    return JSON.parse(await readFile(remoteFile(prId), "utf8")) as RemoteContext
  } catch {
    return undefined
  }
}

/** Download the PR's context comment (if any) and keep it next to the PR's cache. */
export async function importRemoteContext(pr: PRRecord): Promise<RemoteContext | undefined> {
  const comments = await listIssueComments(pr)
  const comment = findContextComment(comments)
  const context = comment ? parseContextComment(comment.body) : undefined
  if (!comment || !context) return undefined
  const remote: RemoteContext = { url: comment.url, author: comment.author, updatedAt: comment.updatedAt, context }
  const target = remoteFile(pr.id)
  await mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(remote))
  await rename(tmp, target)
  return remote
}

// ---------------------------------------------------------------- as reviewer input

/** One file's imported history, in the shape the reviewer prompts expect. */
export function renderRemoteFileHistory(filePath: string, remote: RemoteContext): string | undefined {
  const f = remote.context.files[filePath]
  if (!f) return undefined
  const lines = [`History for ${filePath}, imported from the author's MeatFirewall context (@${remote.author}, ${remote.url}).`]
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
}

/** The imported authoring history as one digest for the reviewer chat. */
export function renderRemoteDigest(remote: RemoteContext): string {
  const c = remote.context
  const parts = [
    `Authoring context imported from @${remote.author}'s MeatFirewall comment (${remote.url}). The reviewer does not have the original transcripts; this is the author's distilled record.`,
    ...(c.note ? [`### The author's summary\n${c.note}`] : []),
    ...c.sessions.map((s) => `### Session ${s.id.slice(0, 8)} (${s.agent}, edited ${s.editedFiles} PR files)\n${s.asks.map((a) => `- user: ${a}`).join("\n")}`),
  ]
  if (c.qa.length) parts.push(`### The author's Q&A with their reviewer\n${c.qa.map((q) => `- ${q.path ? `[${q.path}] ` : ""}Q: ${q.q}\n  A: ${q.a}`).join("\n")}`)
  return parts.join("\n\n").slice(0, 60_000)
}
