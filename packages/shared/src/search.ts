/** Text search over one PR: its diffs, briefs and chat. Pure, so the core and the mock give the same answers. */
import type { Brief, ChatMessage, DiffChunk } from "./domain.ts"
import type { SearchHit } from "./rpc.ts"

export interface SearchSource {
  files: { path: string; diff: string | null | undefined; chunks: readonly DiffChunk[] | (() => readonly DiffChunk[]) }[]
  /** Only briefs of the diff as it is now, with the chunk they are about now. */
  briefs: readonly Brief[]
  messages: readonly ChatMessage[]
}

const MAX = { diff: 40, perFile: 6, brief: 12, chat: 12 }
const WIDTH = 160

/** The part of a text around the match, on one line. */
export function excerpt(text: string, at: number, length: number): string {
  const from = at + length <= WIDTH ? 0 : Math.max(0, at - 40)
  const cut = text
    .slice(from, from + WIDTH)
    .replace(/\s+/g, " ")
    .trim()
  return `${from ? "…" : ""}${cut}${from + WIDTH < text.length ? "…" : ""}`
}

/** Matching lines of a unified diff, changed lines before the unchanged ones around them. */
function* diffLines(diff: string, wanted: string): Generator<{ row: number; line: number; kind: "add" | "del" | "same"; text: string }> {
  const same: { row: number; line: number; kind: "same"; text: string }[] = []
  let old = 0,
    now = 0,
    oldLeft = 0,
    nowLeft = 0
  const rows = diff.split("\n")
  for (let row = 0; row < rows.length; row++) {
    const raw = rows[row]!
    // Counted, because a removed line can itself start with "--" or look like a header.
    if (oldLeft <= 0 && nowLeft <= 0) {
      const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
      if (head) [old, oldLeft, now, nowLeft] = [Number(head[1]), Number(head[2] ?? 1), Number(head[3]), Number(head[4] ?? 1)]
      continue
    }
    const sign = raw[0]
    if (sign === "\\") continue
    const text = raw.slice(1)
    const hit = text.toLowerCase().includes(wanted)
    if (sign === "+") {
      if (hit) yield { row, line: now, kind: "add", text }
      now++
      nowLeft--
    } else if (sign === "-") {
      if (hit) yield { row, line: old, kind: "del", text }
      old++
      oldLeft--
    } else {
      if (hit) same.push({ row, line: now, kind: "same", text })
      old++
      now++
      oldLeft--
      nowLeft--
    }
  }
  yield* same
}

export function searchPR(source: SearchSource, query: string): { hits: SearchHit[]; more: boolean } {
  const wanted = query.trim().toLowerCase()
  if (!wanted) return { hits: [], more: false }
  const hits: SearchHit[] = []
  let more = false
  const find = (text: string) => {
    const at = text.toLowerCase().indexOf(wanted)
    return at < 0 ? null : excerpt(text, at, wanted.length)
  }

  let found = 0
  for (const { path, diff, chunks } of source.files) {
    if (found >= MAX.diff && more) break
    if (!diff || !diff.toLowerCase().includes(wanted)) continue
    let here = 0
    let fileChunks: readonly DiffChunk[] | undefined
    for (const { row, line, kind, text } of diffLines(diff, wanted)) {
      if (found >= MAX.diff || here >= MAX.perFile) {
        more = true
        break
      }
      fileChunks ??= typeof chunks === "function" ? chunks() : chunks
      const chunk = fileChunks.findIndex((c) => c.ranges.some(([from, to]) => row >= from && row < to))
      hits.push({ kind: "diff", path, row, line, change: kind, text: find(text)!, ...(chunk >= 0 ? { chunkIndex: chunk } : {}) })
      found++
      here++
    }
  }

  const paths = new Set(source.files.map((f) => f.path))
  found = 0
  for (const b of source.briefs) {
    if (b.error || !paths.has(b.path)) continue
    const text = [b.title, b.what, b.why, ...b.concerns, ...b.steps.flatMap((s) => [s.title, s.note])].map(find).find((t) => t !== null)
    if (!text) continue
    if (found++ >= MAX.brief) more = true
    else hits.push({ kind: "brief", path: b.path, text, ...(b.chunkIndex !== undefined ? { chunkIndex: b.chunkIndex } : {}) })
  }
  found = 0
  // Newest first: the last thing said is the likeliest to be looked for.
  for (const m of [...source.messages].sort((a, b) => b.createdAt - a.createdAt)) {
    const text = paths.has(m.path) ? find(m.text) : null
    if (!text) continue
    if (found++ >= MAX.chat) more = true
    else hits.push({ kind: "chat", path: m.path, text, messageId: m.id, role: m.role })
  }
  return { hits, more }
}
