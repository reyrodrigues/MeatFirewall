/** Comments on lines: which line of a diff each one belongs to, also after the diff has changed. */
import type { LineComment } from "./domain.ts"

export interface DiffLine {
  /** 0-based line of the file's diff text. */
  row: number
  /** `old` for a removed line, numbered as before the change. Every other line counts as `new`. */
  side: LineComment["side"]
  line: number
  /** The number reached on the other side. */
  other: number
  text: string
}

/** The lines of a unified diff that can carry a comment. */
export function diffLines(diff: string): DiffLine[] {
  const out: DiffLine[] = []
  let old = 0
  let now = 0
  let inHunk = false
  diff.split("\n").forEach((raw, row) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      old = Number(hunk[1])
      now = Number(hunk[2])
      inHunk = true
    } else if (!inHunk) return
    else if (raw.startsWith("-")) out.push({ row, side: "old", line: old++, other: now, text: raw.slice(1) })
    else if (raw.startsWith("+")) out.push({ row, side: "new", line: now++, other: old, text: raw.slice(1) })
    else if (raw.startsWith(" ")) {
      out.push({ row, side: "new", line: now++, other: old, text: raw.slice(1) })
      old++
    }
  })
  return out
}

/**
 * Where a comment belongs now: its line while that still reads the same, else the only line that does.
 * Undefined when the code it was about is gone or could be in several places: a comment is never put on a guess.
 */
export function placeComment(lines: readonly DiffLine[], c: Pick<LineComment, "side" | "line"> & { quote?: string }): DiffLine | undefined {
  const same = lines.find((l) => l.side === c.side && l.line === c.line)
  if (same && (c.quote === undefined || same.text === c.quote)) return same
  if (!c.quote?.trim()) return undefined
  const found = lines.filter((l) => l.side === c.side && l.text === c.quote)
  return found.length === 1 ? found[0] : undefined
}
