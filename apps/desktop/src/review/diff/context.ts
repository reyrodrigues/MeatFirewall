/** The lines around a diff: more of them above and below each part, or the whole file with what was added marked. */
import { outsideRow as outside, type DiffLine } from "@meatfirewall/shared"
import type { DiffDisplayRow } from "./parseDiff"

/** Lines shown by one press. */
export const MORE_LINES = 20

/** Lines that a diff leaves out, on the heading below them or, at the end of the file, on a row of its own. */
export interface DiffGap {
  id: string
  /** Null while the length of the file is not known. */
  size: number | null
  /** Can grow up from the part below it. */
  up: boolean
  /** Can grow down from the part above it. */
  down: boolean
  /** The first line that is left out. */
  from: number
}
/** How many lines of a gap are shown at each of its ends. */
export type Shown = ReadonlyMap<string, { top: number; bottom: number }>

const END = "end"

/** The file's lines, or null when they are not the ones the diff is about. */
export function linesOf(text: string, diff: readonly DiffLine[]): string[] | null {
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  return diff.every((l) => l.side === "old" || lines[l.line - 1] === l.text) ? lines : null
}

function span(range: string | undefined) {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(range ?? "")
  if (!m) return null
  // A side without lines names the line before it.
  const side = (at: string, count = "1") =>
    count === "0" ? { start: Number(at) + 1, end: Number(at) } : { start: Number(at), end: Number(at) + Number(count) - 1 }
  return { old: side(m[1]!, m[2]), now: side(m[3]!, m[4]) }
}

/**
 * The rows of a diff, or of one chunk of it, with the lines asked for around them. A gap ends where another
 * part of the diff begins, also one that is not in `rows`: a change is never shown as if it were none.
 */
export function withContext(
  rows: readonly DiffDisplayRow[],
  diff: readonly DiffLine[],
  text: readonly string[] | null,
  shown: Shown,
): DiffDisplayRow[] {
  const inDiff = diff.flatMap((l) => (l.side === "new" ? [l.line] : [])).sort((a, b) => a - b)
  const out: DiffDisplayRow[] = []
  let last: ReturnType<typeof span> = null
  const put = (from: number, to: number, shift: number) => {
    for (let line = from; line <= to; line++)
      out.push({ rowIndex: outside(line), kind: "ctx", oldLine: line + shift, newLine: line, content: text![line - 1] ?? "" })
  }
  for (const row of rows) {
    const at = row.kind === "hunk" ? span(row.hunkRange) : null
    if (!at) {
      out.push(row)
      continue
    }
    const from = (inDiff.findLast((l) => l < at.now.start) ?? 0) + 1
    const total = at.now.start - from
    const down = last !== null && last.now.end === from - 1
    const shift = at.old.start - at.now.start
    last = at
    if (total <= 0) {
      out.push(row)
      continue
    }
    const id = String(at.now.start)
    const want = text ? shown.get(id) : undefined
    const top = down ? Math.min(want?.top ?? 0, total) : 0
    const bottom = Math.min(want?.bottom ?? 0, total - top)
    const size = total - top - bottom
    put(from, from + top - 1, shift)
    if (size > 0) out.push({ ...row, gap: { id, size, up: true, down, from: from + top } })
    // Nothing is left out before it any more, unless another chunk is.
    else if (!down && from > 1) out.push(row)
    put(at.now.start - bottom, at.now.start - 1, shift)
  }
  if (!last) return out
  const next = inDiff.find((l) => l > last.now.end)
  // A diff ends with three unchanged lines, unless the file ends first.
  const tail = rows.slice(-3)
  if (next === undefined && !(tail.length === 3 && tail.every((r) => r.kind === "ctx"))) return out
  const from = last.now.end + 1
  const to = next !== undefined ? next - 1 : text ? text.length : null
  const total = to === null ? null : to - from + 1
  if (total !== null && total <= 0) return out
  const top = text && total !== null ? Math.min(shown.get(END)?.top ?? 0, total) : 0
  put(from, from + top - 1, last.old.end - last.now.end)
  const size = total === null ? null : total - top
  if (size !== 0)
    out.push({
      rowIndex: outside(0),
      kind: "hunk",
      oldLine: null,
      newLine: null,
      content: "",
      hunkRange: "",
      synthetic: true,
      gap: { id: END, size, up: false, down: true, from: from + top },
    })
  return out
}

export type More = "up" | "down" | "all"
export function reveal(shown: Shown, gap: DiffGap, more: More): Shown {
  const { top, bottom } = shown.get(gap.id) ?? { top: 0, bottom: 0 }
  const all = more === "all"
  const next =
    gap.up && more !== "down"
      ? { top, bottom: bottom + (all ? Infinity : MORE_LINES) }
      : { top: top + (all ? Infinity : MORE_LINES), bottom }
  return new Map(shown).set(gap.id, next)
}

/** The whole file as it is now. Lines of the diff keep their row, so that pins, steps and comments still find them. */
export function fullRows(diff: readonly DiffLine[], added: (row: number) => boolean, text: readonly string[]): DiffDisplayRow[] {
  const known = new Map(diff.flatMap((l) => (l.side === "new" ? [[l.line, l.row] as const] : [])))
  return text.map((content, i) => {
    const row = known.get(i + 1)
    return {
      rowIndex: row ?? outside(i + 1),
      kind: row !== undefined && added(row) ? "add" : "ctx",
      oldLine: null,
      newLine: i + 1,
      content,
    }
  })
}
