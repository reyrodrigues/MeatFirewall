/**
 * The context comment, v1. Both this app and the OpenCode plugin (src/context.ts) read it,
 * so the marker, fence, encoding, field names and severity words must not change.
 */
import { gzipSync } from "node:zlib"
import { HIDDEN_UNICODE_RE, lineName, type WrittenContext } from "@meatfirewall/shared"

export const MARKER = "<!-- meatfirewall:context v1 -->"
/** What a reviewer's model worked out. Another marker, so that nothing takes it for the author's own context. */
export const SHARED_MARKER = "<!-- meatfirewall:inferred-context v1 -->"
export const FENCE = "meatfirewall-context"
/** GitHub rejects comment bodies over 65,536 characters. */
export const BODY_LIMIT = 64_000
/** Importers refuse anything larger after decompression. */
export const PAYLOAD_LIMIT = 5 * 1024 * 1024
/** The published words. The app says "Moderate" for 3; comments say "medium". */
export const PUBLISHED_SEVERITY = ["low touch", "trivial", "low", "medium", "high", "critical"] as const

export interface ContextEdit {
  s: string
  op: string
  prompt?: string
  rationale?: string
  change?: string
}

export interface ContextStepV2 {
  title: string
  note: string
  rows: [number, number][]
}

export interface ContextFile {
  hash: string
  lowTouch?: boolean
  severity?: number
  title?: string
  what?: string
  why?: string
  intent?: string
  concerns?: string[]
  /** v1 steps: index is a hunk, or a chunk of a large file. */
  steps?: { index: number; note: string }[]
  stepCount?: number
  edits?: ContextEdit[]
  verdict?: "approved" | "changes"
  note?: string
  /** Added by this app; the plugin ignores them. */
  stepsV2?: ContextStepV2[]
  chunkTitles?: string[]
  /** The author's comments on lines. `quote` is left out where the code itself is secret. */
  comments?: { side: "old" | "new"; line: number; startLine?: number; quote?: string; body: string }[]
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
  note?: string
  sessions: { agent: string; id: string; asks: string[]; editedFiles: number }[]
  files: Record<string, ContextFile>
  qa: { path?: string; q: string; a: string }[]
  /** Worked out by a model, where no session tells. `key` says from which version of the pull request. */
  inferred?: { key: string; context: WrittenContext }
}

export const clip = (s: string | null | undefined, n: number): string => {
  const t = (s ?? "").replace(/\s+\n/g, "\n").trim()
  if (t.length <= n) return t
  // Do not end on half of a surrogate pair.
  return `${t.slice(0, n - 1).replace(/[\ud800-\udbff]$/, "")}…`
}

/** Control characters, direction overrides, and invisible Unicode can make text read differently from what it is. */
export const clean = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(HIDDEN_UNICODE_RE, "")

/** Untrusted text placed in the readable part: no HTML, no markup, no mentions, one line. */
export const escapeInline = (s: string): string =>
  clean(s)
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]|~]/g, "\\$&")
    .replace(/@(?=[A-Za-z0-9])/g, "@\u200b")

/** A path as a code span inside a table cell. */
export const pathCell = (path: string): string => {
  const p = clip(clean(path).replace(/[\r\n\u2028\u2029]+/g, " "), 200)
  return p.includes("`") ? escapeInline(p) : `\`${p.replace(/\|/g, "\\|")}\``
}

/** Undo escapeInline, so the finished text can be checked for secrets again. */
export const unescapeInline = (s: string): string =>
  s
    .replace(/\\([\\`*_[\]|~])/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/@\u200b/g, "@")

/** `<` and backticks as JSON escapes: the payload can then never close its fence or forge a marker. */
export const serialize = (c: ReviewContext): string => JSON.stringify(c).replace(/</g, "\\u003c").replace(/`/g, "\\u0060")

function payloadOf(json: string): string {
  return json.length < 40_000 ? json : `gz:${gzipSync(json).toString("base64")}`
}

const modelName = (model: string) =>
  `\`${clean(model)
    .replace(/[`\r\n<>]/g, "")
    .slice(0, 100)}\``
const login = (by: string | undefined) => (by && /^[A-Za-z0-9-]+(\[bot\])?$/.test(by) ? `@${by}` : undefined)

function inferredLines(w: WrittenContext): string[] {
  const list = (title: string, items: string[]) =>
    items.length ? [`**${title}**`, "", ...items.map((i) => `- ${escapeInline(i)}`), ""] : []
  return [
    escapeInline(w.summary),
    "",
    ...list("Claimed, but the diff says otherwise", w.unsupported),
    ...list("In the diff, but not mentioned", w.unannounced),
    ...list("Questions for the author", w.questions),
    ...list(
      "Goals",
      w.goals.map((g) => `${g.text} (${g.stated ? "stated in" : "guessed from"} ${g.from})`),
    ),
  ]
}

function sharedSummary(c: ReviewContext, w: WrittenContext): string {
  return [
    SHARED_MARKER,
    "## What this pull request is for",
    "",
    `It came without its authoring history, so ${modelName(w.model)} worked this out from the description, the commits and the diff${login(c.by) ? ` for ${login(c.by)}'s review` : ""}. The author has not confirmed it.`,
    "",
    ...inferredLines(w),
    "Reviewers using MeatFirewall start from this automatically, until the pull request changes.",
  ].join("\n")
}

export function summaryOf(c: ReviewContext, shared = false): string {
  if (shared && c.inferred) return sharedSummary(c, c.inferred.context)
  const entries = Object.entries(c.files)
  const reviewed = entries.filter(([, f]) => !f.lowTouch)
  const counts = [5, 4, 3, 2, 1]
    .map((s) => [s, reviewed.filter(([, f]) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${PUBLISHED_SEVERITY[s]}`)
    .join(", ")
  const rows = [...reviewed]
    .sort((a, b) => (b[1].severity ?? 0) - (a[1].severity ?? 0))
    .slice(0, 40)
    .map(
      ([p, f]) =>
        `| ${pathCell(p)} | ${f.severity ? PUBLISHED_SEVERITY[f.severity] : "–"} | ${f.intent ? escapeInline(f.intent) : "–"} | ${escapeInline(clip(f.title, 140))} |`,
    )
  const flagged = entries.filter(([, f]) => f.verdict === "changes")
  const onLines = entries.flatMap(([p, f]) => (f.comments ?? []).map((x) => [p, x] as const))
  const by = login(c.by) ? ` by ${login(c.by)}` : ""
  const model = c.model ? ` with ${modelName(c.model)}` : ""
  return [
    MARKER,
    "## MeatFirewall review context",
    "",
    `Self-reviewed${by}${model}: ${reviewed.length} file${reviewed.length === 1 ? "" : "s"} reviewed${counts ? ` (${counts})` : ""}, ${entries.length - reviewed.length} low-touch. ${c.sessions.length} authoring session${c.sessions.length === 1 ? "" : "s"}.`,
    "",
    ...(c.note
      ? [
          c.note
            .split(/\r?\n/)
            .map((l) => `> ${escapeInline(l)}`)
            .join("\n"),
          "",
        ]
      : []),
    ...(c.inferred
      ? [
          "### What it is for",
          "",
          `No agent session was found, so ${modelName(c.inferred.context.model)} worked this out from the description, the commits and the diff.`,
          "",
          ...inferredLines(c.inferred.context),
        ]
      : []),
    ...(flagged.length
      ? [
          "**Flagged by the author:**",
          "",
          ...flagged.slice(0, 40).map(([p, f]) => `- ${pathCell(p)}${f.note ? `: ${escapeInline(clip(f.note, 300))}` : ""}`),
          ...(flagged.length > 40 ? [`- and ${flagged.length - 40} more`] : []),
          "",
        ]
      : []),
    ...(onLines.length
      ? [
          "**Comments by the author:**",
          "",
          ...onLines.slice(0, 40).map(([p, x]) => `- ${pathCell(p)}, ${lineName(x)}: ${escapeInline(clip(x.body, 300))}`),
          ...(onLines.length > 40 ? [`- and ${onLines.length - 40} more`] : []),
          "",
        ]
      : []),
    "Reviewers using MeatFirewall get the authoring history, per-file briefs and Q&A below automatically.",
    "",
    rows.length ? "| File | Severity | Intent | Summary |\n|---|---|---|---|\n" + rows.join("\n") : "",
  ].join("\n")
}

const assemble = (c: ReviewContext, json: string, shared: boolean): string =>
  `${summaryOf(c, shared)}\n\n<details><summary>Machine-readable context (for MeatFirewall)</summary>\n\n\`\`\`${FENCE}\n${payloadOf(json)}\n\`\`\`\n\n</details>\n`

export interface Rendered {
  body: string
  context: ReviewContext
  dropped: string[]
}

const files = (c: ReviewContext) => Object.values(c.files)

/** Least important first. */
const SHRINKERS: [label: string, apply: (c: ReviewContext) => void][] = [
  ["Code snippets from the edit history", (c) => files(c).forEach((f) => f.edits?.forEach((e) => delete e.change))],
  ["Exact line ranges of the walkthrough steps", (c) => files(c).forEach((f) => delete f.stepsV2)],
  ["Older Q&A, and the ends of long answers", (c) => (c.qa = c.qa.slice(-10).map((q) => ({ ...q, a: clip(q.a, 800) })))],
  ["All but the last 4 edits of each file", (c) => files(c).forEach((f) => f.edits && (f.edits = f.edits.slice(-4)))],
  [
    "Walkthrough steps and the ends of long explanations",
    (c) =>
      files(c).forEach((f) => {
        if (f.why !== undefined) f.why = clip(f.why, 500)
        if (f.what !== undefined) f.what = clip(f.what, 300)
        delete f.steps
        delete f.chunkTitles
      }),
  ],
  ["All Q&A", (c) => (c.qa = [])],
  ["All edit history", (c) => files(c).forEach((f) => delete f.edits)],
  ["All but two opening requests per session", (c) => c.sessions.forEach((s) => (s.asks = s.asks.slice(0, 2).map((a) => clip(a, 200))))],
  [
    "Descriptions, concerns and verdict notes",
    (c) =>
      files(c).forEach((f) => {
        if (f.why !== undefined) f.why = clip(f.why, 160)
        delete f.what
        delete f.concerns
        delete f.note
      }),
  ],
  ["The ends of long comments on lines", (c) => files(c).forEach((f) => f.comments?.forEach((x) => (x.body = clip(x.body, 300))))],
  ["Reasons and intent", (c) => files(c).forEach((f) => (delete f.why, delete f.intent))],
  ["What each file's change is for", (c) => c.inferred && (c.inferred.context.files = {})],
  ["Entries for low-touch files", (c) => (c.files = Object.fromEntries(Object.entries(c.files).filter(([, f]) => !f.lowTouch)))],
]

/** A readable summary, then the machine-readable context. Shrinks until it fits, and says what went. */
export function renderContextComment(input: ReviewContext, limit = BODY_LIMIT, shared = false): Rendered {
  const c: ReviewContext = {
    ...structuredClone({ ...input, files: {} }),
    files: Object.fromEntries(Object.entries(input.files).map(([p, f]) => [p, structuredClone(f)])),
  }
  const dropped: string[] = []
  let json = serialize(c)
  let body = assemble(c, json, shared)
  const fits = () => body.length <= limit && json.length <= PAYLOAD_LIMIT
  const apply = (label: string, fn: () => void) => {
    const before = json
    fn()
    json = serialize(c)
    if (json === before) return
    body = assemble(c, json, shared)
    dropped.push(label)
  }
  for (const [label, shrink] of SHRINKERS) {
    if (fits()) break
    apply(label, () => shrink(c))
  }
  // Thousands of files: keep the most severe. The payload is never cut mid-JSON.
  const total = Object.keys(c.files).length
  while (!fits() && Object.keys(c.files).length > 0) {
    const ranked = Object.entries(c.files).sort((x, y) => (y[1].severity ?? 0) - (x[1].severity ?? 0))
    c.files = Object.fromEntries(ranked.slice(0, Math.floor(ranked.length * 0.8)))
    json = serialize(c)
    body = assemble(c, json, shared)
  }
  const gone = total - Object.keys(c.files).length
  if (gone) dropped.push(`Briefs and verdicts for ${gone} of the least severe files`)
  if (!fits()) apply("The list of authoring sessions", () => (c.sessions = []))
  if (!fits()) apply("The ranking of the files", () => c.inferred && (delete c.inferred.context.order, delete c.inferred.context.skip))
  if (!fits() && !shared) apply("What the model worked out", () => delete c.inferred)
  if (!fits()) apply("Your summary note", () => delete c.note)
  if (!fits()) throw new Error("The review context cannot be made small enough to publish")
  return { body, context: c, dropped }
}
