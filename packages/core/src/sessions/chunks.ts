/**
 * Chunked review for large files.
 *
 * A file whose change exceeds LARGE_FILE_LINES (additions + deletions) is split
 * into review chunks of about MAX_CHUNK_ROWS diff rows. Small neighbouring hunks
 * are packed together; a change block exceeding the budget is split into paired
 * del/add slices so rewrites stay side-by-side.
 */

import { LARGE_FILE_LINES, type DiffChunk } from "@meatfirewall/shared"

export { LARGE_FILE_LINES }
export const MAX_CHUNK_ROWS = 200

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
    const l = lines[i] ?? ""
    const m = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    let k: Kind
    if (m) {
      if (h === -1) preambleEnd = i
      h++
      oldLine = Number(m[1])
      newLine = Number(m[2])
      sec = (m[3] ?? "").trim()
      k = "hunk"
    } else if (h === -1) {
      k = "other"
    } else if (l.startsWith("+")) k = "add"
    else if (l.startsWith("-")) k = "del"
    else if (l.startsWith(" ")) k = "ctx"
    else k = "other" // "\ No newline at end of file"
    kind.push(k)
    oldAt.push(oldLine)
    newAt.push(newLine)
    section.push(sec)
    hunk.push(h)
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
      let j = i + 1
      while (j < p.end && (p.kind[j] === "ctx" || p.kind[j] === "other")) j++
      for (let s = i; s < j; s += MAX_CHUNK_ROWS) {
        const stop = Math.min(j, s + MAX_CHUNK_ROWS)
        units.push({ ranges: [[s, stop]], rows: stop - s })
      }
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
      const pieces = Math.ceil(size / MAX_CHUNK_ROWS)
      const dk = Math.ceil(dels.length / pieces)
      const ak = Math.ceil(adds.length / pieces)
      for (let partIdx = 0; partIdx < pieces; partIdx++) {
        const d = dels.slice(partIdx * dk, (partIdx + 1) * dk)
        const a = adds.slice(partIdx * ak, (partIdx + 1) * ak)
        const ranges: [number, number][] = []
        const dFirst = d[0]
        const dLast = d[d.length - 1]
        if (dFirst !== undefined && dLast !== undefined) ranges.push([dFirst, dLast + 1])
        const aFirst = a[0]
        const aLast = a[a.length - 1]
        if (aFirst !== undefined && aLast !== undefined) ranges.push([aFirst, aLast + 1])
        if (ranges.length) {
          units.push({ ranges, rows: d.length + a.length, part: `part ${partIdx + 1}/${pieces}` })
        }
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
  const first = idx[0] ?? 0
  const o = oldStart ?? Math.max(0, (p.oldAt[first] ?? 0) - 1)
  const n = newStart ?? Math.max(0, (p.newAt[first] ?? 0) - 1)
  const sec = p.section[first] ?? ""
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
      groups[groups.length - 1]?.push(i)
    }
  }
  let prevEnd = -1
  let prevHunk = -2
  for (const r of chunk.ranges) {
    const contiguous = r[0] === prevEnd
    const pairedHalf =
      !contiguous && prevEnd !== -1 && p.kind[r[0]] === "add" && p.kind[prevEnd - 1] === "del" && p.hunk[r[0]] === prevHunk
    const startsHunk = p.kind[r[0]] === "hunk"
    pushRange(r, (contiguous && !startsHunk) || pairedHalf)
    prevEnd = r[1]
    prevHunk = p.hunk[r[1] - 1] ?? -2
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
    for (const [s, e] of ranges) {
      for (let i = s; i < e; i++) {
        if (p.kind[i] === "add") additions++
        else if (p.kind[i] === "del") deletions++
      }
    }
    const groups = groupsOf(p, { ranges }).filter((g) => hasChanges(p, g))
    const firstGroup = groups[0]
    const first = firstGroup ? groupHeader(p, firstGroup) : { header: "@@", oldStart: 0, newStart: 0 }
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
    for (const i of g) {
      const line = p.lines[i]
      if (line !== undefined) out.push(line)
    }
  }
  return out.join("\n")
}

/**
 * Changed lines of a diff fragment, trimmed and prefixed with `+ ` / `- ` so
 * added and removed lines remain distinguishable when passed to `renderFileHistory`.
 */
export function changedLines(diff: string): string[] {
  const out = new Set<string>()
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue
    if (l.startsWith("+")) out.add(`+ ${l.slice(1).trim()}`)
    else if (l.startsWith("-")) out.add(`- ${l.slice(1).trim()}`)
  }
  return [...out]
}
