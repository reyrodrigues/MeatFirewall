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

/** Rows of lines that a diff leaves out. Negative, so that no step or chunk of the diff can mean one of them. */
const OUTSIDE = 1_000_000
export const outsideRow = (line: number): number => -(OUTSIDE + line)
/** The line of the file that such a row stands for. */
export const outsideLine = (row: number): number | undefined => (row < -OUTSIDE ? -row - OUTSIDE : undefined)

/** Every line of the file as it is after the change. Those of the diff keep their row. Null when this is not the file the diff is about. */
export function fileLines(text: string, diff: readonly DiffLine[]): DiffLine[] | null {
  const all = text.split("\n")
  if (all.at(-1) === "") all.pop()
  const known = new Map(diff.flatMap((l) => (l.side === "new" ? [[l.line, l] as const] : [])))
  for (const l of known.values()) if (all[l.line - 1] !== l.text) return null
  return all.map((text, i) => known.get(i + 1) ?? { row: outsideRow(i + 1), side: "new", line: i + 1, other: 0, text })
}

/** The line of the diff that takes a comment on lines outside of it, or partly outside. The later one of two that are as near. */
export function nearestLine(diff: readonly DiffLine[], c: Pick<LineComment, "line" | "startLine">): DiffLine | undefined {
  const away = (l: DiffLine) => Math.max((c.startLine ?? c.line) - l.line, l.line - c.line, 0)
  return diff
    .filter((l) => l.side === "new")
    .reduce<DiffLine | undefined>((best, l) => (best && away(best) < away(l) ? best : l), undefined)
}

/** The line a host's comment is on. GitHub and GitLab may number an unchanged line by its old side. */
export function hostLine(lines: readonly DiffLine[], at: Pick<LineComment, "side" | "line">): DiffLine | undefined {
  // Added lines carry the number of the old line they precede, so the unchanged line is the last one with it.
  return (
    lines.find((l) => l.side === at.side && l.line === at.line) ??
    (at.side === "old" ? lines.findLast((l) => l.side === "new" && l.other === at.line) : undefined)
  )
}

/**
 * Where a comment belongs now: its line while that still reads the same, else the only line that does.
 * Undefined when the code it was about is gone or could be in several places: a comment is never put on a guess.
 */
export function placeRange(
  lines: readonly DiffLine[],
  c: Pick<LineComment, "side" | "line" | "startLine"> & { quote?: string },
): DiffLine[] | undefined {
  const side = lines.filter((l) => l.side === c.side)
  const first = c.startLine ?? c.line
  const count = c.line - first + 1
  const quote = count > 1 ? c.quote?.split("\n") : c.quote === undefined ? undefined : [c.quote]
  const at = (i: number) => {
    if (i < 0) return undefined
    const run = side.slice(i, i + count)
    // Without a gap: a host takes no comment across two parts of a diff.
    return run.length === count && run.every((l, n) => l.line === run[0]!.line + n && (!quote || l.text === quote[n])) ? run : undefined
  }
  const same = at(side.findIndex((l) => l.line === first))
  if (same) return same
  if (!c.quote?.trim()) return undefined
  const found = side.flatMap((l, i) => (l.text === quote![0] ? [at(i)] : [])).filter((run) => run !== undefined)
  return found.length === 1 ? found[0] : undefined
}

/** The line its pin is on: the last one, for a comment about several. */
export const placeComment = (lines: readonly DiffLine[], c: Parameters<typeof placeRange>[1]): DiffLine | undefined =>
  placeRange(lines, c)?.at(-1)

/**
 * What a comment on the selected lines is about. Removed lines are numbered apart from the others, so they count
 * only when nothing else is selected. Of a selection across two parts of the diff, the last part.
 */
export function commentRange(picked: readonly DiffLine[]): DiffLine[] {
  const now = picked.filter((l) => l.side === "new")
  const side = now.length ? now : picked
  const gap = side.findLastIndex((l, i) => i > 0 && l.line !== side[i - 1]!.line + 1)
  return side.slice(Math.max(0, gap))
}

/** "line 7", "removed lines 3 to 5". */
export const lineName = (at: Pick<LineComment, "side" | "line" | "startLine">): string =>
  `${at.side === "old" ? "removed " : ""}${at.startLine && at.startLine < at.line ? `lines ${at.startLine} to ${at.line}` : `line ${at.line}`}`
