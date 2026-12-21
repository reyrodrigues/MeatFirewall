// Walkthrough steps (plan §5.1). Rows are 0-based line indexes into the file's
// unified diff text, the same coordinates as DiffChunk.ranges. Code guarantees that
// the steps together show every changed row.
import type { BriefStep, DiffChunk } from "@meatfirewall/shared"

export const MAX_MODEL_STEPS = 6

export interface RawStep { title: string; note: string; rows: [number, number][] }

export interface DiffScope {
  lines: string[]
  /** Hunk headers and bodies inside the scope. */
  rows: Set<number>
  /** Added and removed rows inside the scope, ascending. */
  changed: number[]
  /** Rows of each hunk inside the scope. */
  hunks: number[][]
}

/** The whole diff, or only the lines of one chunk. */
export function diffScope(diff: string, chunk?: Pick<DiffChunk, "ranges">): DiffScope {
  const lines = diff.split("\n")
  const inChunk = chunk ? new Set(chunk.ranges.flatMap(([s, e]) => Array.from({ length: Math.max(0, e - s) }, (_, i) => s + i))) : undefined
  const rows = new Set<number>()
  const changed: number[] = []
  const hunks: number[][] = []
  let current: number[] | undefined
  lines.forEach((line, i) => {
    if (line.startsWith("@@")) {
      current = []
      hunks.push(current)
    } else if (!current || !/^[ +\\-]/.test(line)) {
      if (line.startsWith("diff --git")) current = undefined
      return
    }
    if (inChunk && !inChunk.has(i)) return
    current.push(i)
    rows.add(i)
    if (line.startsWith("+") || line.startsWith("-")) changed.push(i)
  })
  return { lines, rows, changed, hunks: hunks.filter((h) => h.length > 0) }
}

/** Ascending row numbers to inclusive ranges. */
export function toRanges(rows: number[]): [number, number][] {
  const out: [number, number][] = []
  for (const r of rows) {
    const last = out.at(-1)
    if (last && r <= last[1] + 1) last[1] = Math.max(last[1], r)
    else out.push([r, r])
  }
  return out
}

/** `shown` are the rows the model saw: its steps cannot reach past them. */
export function normalizeSteps(raw: RawStep[], scope: DiffScope, shown?: ReadonlySet<number>): BriefStep[] {
  const changed = new Set(scope.changed)
  const valid: BriefStep[] = []
  for (const step of raw) {
    const ranges: [number, number][] = []
    for (const [from, to] of step.rows) {
      if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) continue
      const inside: number[] = []
      for (let i = Math.max(0, from); i <= Math.min(to, scope.lines.length - 1); i++) if (scope.rows.has(i) && (!shown || shown.has(i))) inside.push(i)
      // A range that shows no change is not part of a walkthrough of changes.
      ranges.push(...toRanges(inside).filter(([s, e]) => scope.changed.some((c) => c >= s && c <= e)))
    }
    if (ranges.length === 0) continue
    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    valid.push({ title: step.title, note: step.note, rows: ranges })
  }
  valid.sort((a, b) => a.rows[0]![0] - b.rows[0]![0])
  const steps = valid.slice(0, MAX_MODEL_STEPS)

  if (steps.length === 0) {
    return scope.hunks
      .filter((h) => h.some((i) => changed.has(i)))
      .map((h, i) => ({ title: `Change ${i + 1}`, note: "", rows: toRanges(h) }))
  }
  const covered = new Set<number>()
  for (const s of steps) for (const [from, to] of s.rows) for (let i = from; i <= to; i++) covered.add(i)
  const missing = scope.changed.filter((i) => !covered.has(i))
  if (missing.length) steps.push({ title: "Remaining changes", note: "Changes the walkthrough above does not cover.", rows: toRanges(missing) })
  return steps
}

// Chunk briefs are cached by content, but a chunk moves when earlier lines of the
// file change. Their rows are therefore stored as positions within the chunk.

/** The chunk's lines without hunk headers, whose line numbers shift between commits. */
export function chunkRows(diff: string, chunk: Pick<DiffChunk, "ranges">): number[] {
  const lines = diff.split("\n")
  return chunk.ranges
    .flatMap(([s, e]) => Array.from({ length: Math.max(0, e - s) }, (_, i) => s + i))
    .filter((i) => lines[i] !== undefined && !lines[i]!.startsWith("@@"))
    .sort((a, b) => a - b)
}

export function toChunkRelative(steps: BriefStep[], rows: number[]): BriefStep[] {
  return steps.flatMap((s) => {
    const rel = s.rows.flatMap(([from, to]): [number, number][] => {
      const first = rows.findIndex((r) => r >= from)
      const last = rows.findLastIndex((r) => r <= to)
      return first >= 0 && last >= first ? [[first, last]] : []
    })
    return rel.length ? [{ ...s, rows: rel }] : []
  })
}

export function fromChunkRelative(steps: BriefStep[], rows: number[]): BriefStep[] {
  return steps.flatMap((s) => {
    const abs = s.rows.flatMap(([from, to]): [number, number][] => {
      const a = rows[from]
      const b = rows[to]
      return a === undefined || b === undefined ? [] : [[a, b]]
    })
    return abs.length ? [{ ...s, rows: abs }] : []
  })
}
