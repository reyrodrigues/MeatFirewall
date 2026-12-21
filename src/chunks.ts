/**
 * Chunked review for large files.
 *
 * A file whose change exceeds LARGE_FILE_LINES (additions + deletions) is not
 * reviewed as one diff. It is split into review chunks of about
 * MAX_CHUNK_ROWS diff rows and reviewed chunk by chunk: the reviewer only sees
 * the current chunk, and the GUI shows chunks collapsed until the review
 * reaches them.
 *
 * Packing rules:
 * - Small neighbouring hunks are packed together (no 2-line chunks to click through).
 * - A change block (consecutive -/+ lines) that exceeds the budget is split into
 *   pieces that pair a slice of the removed lines with the matching slice of the
 *   added lines, so a rewrite is reviewed as "old next to new", never as
 *   "200 deletions now, their replacement three chunks later".
 * A chunk is therefore a list of line ranges in the file's diff text.
 */

import type { PRFile } from "./types.ts"

export const LARGE_FILE_LINES = 1000
export const MAX_CHUNK_ROWS = 200

export interface DiffChunk {
  index: number
  /** Line ranges [start, end) in the file's unified diff text, in presentation order. */
  ranges: [number, number][]
  /** Smallest start / largest end of `ranges`. */
  startLine: number
  endLine: number
  /** Display header: first group's @@ header (+ "part k/n" or "+N more hunks"). */
  header: string
  oldStart: number
  newStart: number
  additions: number
  deletions: number
}

export function isLargeFile(file: Pick<PRFile, "additions" | "deletions">): boolean {
  return file.additions + file.deletions > LARGE_FILE_LINES
}

type Kind = "hunk" | "add" | "del" | "ctx" | "other"

interface Parsed {
  lines: string[]
  kind: Kind[]
  /** Old/new line counters *before* each line. */
  oldAt: number[]
  newAt: number[]
  /** Hunk section text (after the second @@) for the hunk each line belongs to. */
  section: string[]
  /** Index of the hunk (0-based) each line belongs to; -1 for the preamble. */
  hunk: number[]
  preambleEnd: number
  end: number
}

function parse(diff: string): Parsed {
  const lines = diff.split("\n")
  // Ignore the trailing empty line produced by a final newline.
  let end = lines.length
  while (end > 0 && lines[end - 1] === "") end--
  const kind: Kind[] = []
  const oldAt: number[] = []
  const newAt: number[] = []
  const section: string[] = []
  const hunk: number[] = []
  let oldLine = 0
  let newLine = 0
  let sec = ""
  let h = -1
  let preambleEnd = end
  for (let i = 0; i < end; i++) {
    const l = lines[i]
    const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    if (m) {
      if (h === -1) preambleEnd = i
      h++
      oldLine = Number(m[1])
      newLine = Number(m[2])
      sec = m[3].trim()
      kind.push("hunk")
    } else if (h === -1) {
      kind.push("other")
    } else if (l.startsWith("+")) kind.push("add")
    else if (l.startsWith("-")) kind.push("del")
    else if (l.startsWith(" ")) kind.push("ctx")
    else kind.push("other") // "\ No newline at end of file"
    oldAt.push(oldLine)
    newAt.push(newLine)
    section.push(sec)
    hunk.push(h)
    const k = kind[i]
    if (k === "del") oldLine++
    else if (k === "add") newLine++
    else if (k === "ctx") {
      oldLine++
      newLine++
    }
  }
  return { lines, kind, oldAt, newAt, section, hunk, preambleEnd, end }
}

/** An indivisible packing unit: one or two ranges plus its row count. */
interface Unit {
  ranges: [number, number][]
  rows: number
  /** "part k/n" label when a change block was split. */
  part?: string
}

function unitsOf(p: Parsed): Unit[] {
  const units: Unit[] = []
  let i = p.preambleEnd
  while (i < p.end) {
    const k = p.kind[i]
    if (k === "hunk" || k === "ctx" || k === "other") {
      // Hunk header + context (+ "\ No newline" notes): contiguous, split only if huge.
      let j = i + 1
      while (j < p.end && (p.kind[j] === "ctx" || p.kind[j] === "other")) j++
      for (let s = i; s < j; s += MAX_CHUNK_ROWS) units.push({ ranges: [[s, Math.min(j, s + MAX_CHUNK_ROWS)]], rows: Math.min(j, s + MAX_CHUNK_ROWS) - s })
      i = j
      continue
    }
    // Change block: maximal run of -/+ lines (git emits all - then all +).
    let j = i
    while (j < p.end && (p.kind[j] === "add" || p.kind[j] === "del")) j++
    const dels: number[] = []
    const adds: number[] = []
    for (let x = i; x < j; x++) (p.kind[x] === "del" ? dels : adds).push(x)
    const size = j - i
    if (size <= MAX_CHUNK_ROWS) {
      units.push({ ranges: [[i, j]], rows: size })
    } else {
      // Pair slices: piece k = dels[k*dk ..] followed by adds[k*ak ..].
      const pieces = Math.ceil(size / MAX_CHUNK_ROWS)
      const dk = Math.ceil(dels.length / pieces)
      const ak = Math.ceil(adds.length / pieces)
      for (let k = 0; k < pieces; k++) {
        const d = dels.slice(k * dk, (k + 1) * dk)
        const a = adds.slice(k * ak, (k + 1) * ak)
        const ranges: [number, number][] = []
        if (d.length) ranges.push([d[0], d[d.length - 1] + 1])
        if (a.length) ranges.push([a[0], a[a.length - 1] + 1])
        if (ranges.length) units.push({ ranges, rows: d.length + a.length, part: `part ${k + 1}/${pieces}` })
      }
    }
    i = j
  }
  return units
}

function mergeRanges(ranges: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const r of ranges) {
    const last = out[out.length - 1]
    if (last && last[1] === r[0]) last[1] = r[1]
    else out.push([r[0], r[1]])
  }
  return out
}

/** Unified-diff header for a group of lines presented together. */
function groupHeader(p: Parsed, idx: number[]): { header: string; oldStart: number; newStart: number } {
  let oldStart: number | undefined
  let newStart: number | undefined
  let oldCount = 0
  let newCount = 0
  for (const i of idx) {
    const k = p.kind[i]
    if (k === "del" || k === "ctx") {
      oldStart ??= p.oldAt[i]
      oldCount++
    }
    if (k === "add" || k === "ctx") {
      newStart ??= p.newAt[i]
      newCount++
    }
  }
  const first = idx[0]
  const o = oldStart ?? Math.max(0, p.oldAt[first] - 1)
  const n = newStart ?? Math.max(0, p.newAt[first] - 1)
  const sec = p.section[first]
  return { header: `@@ -${o},${oldCount} +${n},${newCount} @@${sec ? ` ${sec}` : ""}`, oldStart: o, newStart: n }
}

/**
 * Body lines of a chunk grouped into presentable hunks: lines that are
 * contiguous in the source diff stay in one group; a paired piece (dels slice +
 * adds slice) is one group as well.
 */
function groupsOf(p: Parsed, chunk: Pick<DiffChunk, "ranges">): number[][] {
  const groups: number[][] = []
  const pushRange = (r: [number, number], continueGroup: boolean) => {
    // A hunk header inside the range (packed neighbouring hunks) always starts a new group.
    let open = continueGroup && groups.length > 0
    for (let i = r[0]; i < r[1]; i++) {
      if (p.kind[i] === "hunk") {
        open = false
        continue
      }
      if (!open) {
        groups.push([])
        open = true
      }
      groups[groups.length - 1].push(i)
    }
  }
  let prevEnd = -1
  let prevHunk = -2
  for (const r of chunk.ranges) {
    // Same group when contiguous with the previous range, or the del→add half of a pair in the same hunk.
    const contiguous = r[0] === prevEnd
    const pairedHalf = !contiguous && prevEnd !== -1 && p.kind[r[0]] === "add" && p.kind[prevEnd - 1] === "del" && p.hunk[r[0]] === prevHunk
    const startsHunk = p.kind[r[0]] === "hunk"
    pushRange(r, (contiguous && !startsHunk) || pairedHalf)
    prevEnd = r[1]
    prevHunk = p.hunk[r[1] - 1]
  }
  return groups
}

const hasChanges = (p: Parsed, g: number[]) => g.some((i) => p.kind[i] === "add" || p.kind[i] === "del")

/** Split one file's unified diff into review chunks. */
export function chunkDiff(diff: string): { preambleEnd: number; chunks: DiffChunk[] } {
  const p = parse(diff)
  const units = unitsOf(p)
  const packed: Unit[][] = []
  let current: Unit[] = []
  let rows = 0
  for (const u of units) {
    if (current.length && rows + u.rows > MAX_CHUNK_ROWS) {
      packed.push(current)
      current = []
      rows = 0
    }
    current.push(u)
    rows += u.rows
  }
  if (current.length) packed.push(current)

  const chunks: DiffChunk[] = packed.map((us, index) => {
    const ranges = mergeRanges(us.flatMap((u) => u.ranges))
    let additions = 0
    let deletions = 0
    for (const [s, e] of ranges) for (let i = s; i < e; i++) p.kind[i] === "add" ? additions++ : p.kind[i] === "del" && deletions++
    // Context-only groups (a hunk's trailing context left over after a split) carry no change.
    const groups = groupsOf(p, { ranges }).filter((g) => hasChanges(p, g))
    const first = groups[0] ? groupHeader(p, groups[0]) : { header: "@@", oldStart: 0, newStart: 0 }
    const part = us.find((u) => u.part)?.part
    const extra = groups.length > 1 ? ` (+${groups.length - 1} more hunk${groups.length === 2 ? "" : "s"})` : ""
    return {
      index,
      ranges,
      startLine: Math.min(...ranges.map((r) => r[0])),
      endLine: Math.max(...ranges.map((r) => r[1])),
      header: `${first.header}${part ? ` (${part})` : ""}${extra}`,
      oldStart: first.oldStart,
      newStart: first.newStart,
      additions,
      deletions,
    }
  })
  return { preambleEnd: p.preambleEnd, chunks }
}

/** A standalone diff for one chunk: the file preamble plus each group with a valid @@ header. */
export function chunkText(diff: string, preambleEnd: number, chunk: Pick<DiffChunk, "ranges">): string {
  const p = parse(diff)
  const out = p.lines.slice(0, preambleEnd)
  for (const g of groupsOf(p, chunk)) {
    if (!hasChanges(p, g)) continue
    out.push(groupHeader(p, g).header)
    for (const i of g) out.push(p.lines[i])
  }
  return out.join("\n")
}

/** Changed lines of a diff fragment, trimmed, for matching edit snippets to chunks. */
export function changedLines(diffText: string): { added: Set<string>; removed: Set<string> } {
  const added = new Set<string>()
  const removed = new Set<string>()
  for (const l of diffText.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue
    if (l.startsWith("+")) added.add(l.slice(1).trim())
    else if (l.startsWith("-")) removed.add(l.slice(1).trim())
  }
  return { added, removed }
}
