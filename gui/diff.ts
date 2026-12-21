// Unified-diff parser for the custom diff renderer.
// Produces flat rows so a virtual list can draw them without re-parsing.

export interface DiffRow {
  kind: "header" | "hunk" | "add" | "del" | "ctx" | "note"
  oldNum: number | null
  newNum: number | null
  text: string
  /** 0-based line index in the source diff text (used to group rows into review chunks). */
  line: number
}

export function parseDiff(patch: string): DiffRow[] {
  const rows: DiffRow[] = []
  let oldLine = 0
  let newLine = 0
  const lines = patch.split("\n")
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line]
    if (raw.startsWith("diff --git") || raw.startsWith("index ") || raw.startsWith("--- ") || raw.startsWith("+++ ") || raw.startsWith("new file") || raw.startsWith("deleted file") || raw.startsWith("old mode") || raw.startsWith("new mode") || raw.startsWith("similarity") || raw.startsWith("rename ")) {
      rows.push({ kind: "header", oldNum: null, newNum: null, text: raw, line })
      continue
    }
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      rows.push({ kind: "hunk", oldNum: null, newNum: null, text: raw, line })
      continue
    }
    if (raw.startsWith("+")) {
      rows.push({ kind: "add", oldNum: null, newNum: newLine++, text: raw.slice(1), line })
    } else if (raw.startsWith("-")) {
      rows.push({ kind: "del", oldNum: oldLine++, newNum: null, text: raw.slice(1), line })
    } else if (raw.startsWith("\\")) {
      rows.push({ kind: "note", oldNum: null, newNum: null, text: raw, line })
    } else if (raw.startsWith(" ")) {
      rows.push({ kind: "ctx", oldNum: oldLine++, newNum: newLine++, text: raw.slice(1), line })
    } else if (raw.length > 0) {
      rows.push({ kind: "ctx", oldNum: null, newNum: null, text: raw, line })
    }
  }
  return rows
}
export interface DiffChunk {
  index: number
  /** [start, end) line ranges in the file diff text, in presentation order. */
  ranges: [number, number][]
  startLine: number
  endLine: number
  header: string
  additions: number
  deletions: number
}

export interface ChunkProgress {
  current: number
  reviewed: number[]
  total: number
}

export type ChunkStatus = "current" | "reviewed" | "pending"

/** What the diff list renders: plain rows, or a collapsible chunk header (large files). */
export type DisplayItem =
  | { kind: "row"; row: DiffRow }
  | { kind: "chunk"; chunk: DiffChunk; status: ChunkStatus; expanded: boolean }

/**
 * Build the rendered list. Without chunks: the plain rows. With chunks (large
 * file): the file preamble, then one header per chunk; a chunk's rows appear
 * only once the review reaches it (current) or has passed it (reviewed).
 * A chunk may pair non-adjacent ranges (removed slice + its replacement), so
 * rows are looked up by diff line. Returns the current header's item index.
 */
export function buildItems(rows: DiffRow[], chunks: DiffChunk[], progress: ChunkProgress | null): { items: DisplayItem[]; currentAt?: number } {
  if (chunks.length === 0 || !progress) return { items: rows.map((row) => ({ kind: "row", row })) }
  const status = (i: number): ChunkStatus => (progress.current === i ? "current" : progress.reviewed.includes(i) ? "reviewed" : "pending")
  const byLine = new Map<number, DiffRow>()
  for (const row of rows) byLine.set(row.line, row)
  const firstHunk = Math.min(...chunks.map((c) => c.startLine))
  const items: DisplayItem[] = rows.filter((r) => r.line < firstHunk).map((row) => ({ kind: "row", row }))
  let currentAt: number | undefined
  for (const chunk of chunks) {
    const st = status(chunk.index)
    const expanded = st !== "pending"
    if (st === "current") currentAt = items.length
    items.push({ kind: "chunk", chunk, status: st, expanded })
    if (!expanded) continue
    const ranges = chunk.ranges?.length ? chunk.ranges : [[chunk.startLine, chunk.endLine] as [number, number]]
    ranges.forEach(([s, e], ri) => {
      for (let line = s; line < e; line++) {
        const row = byLine.get(line)
        if (!row) continue
        // The chunk header stands in for an @@ row that opens the chunk.
        if (ri === 0 && line === s && row.kind === "hunk") continue
        items.push({ kind: "row", row })
      }
    })
  }
  return { items, currentAt }
}
