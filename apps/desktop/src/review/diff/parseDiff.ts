import type { DiffChunk } from "@meatfirewall/shared"
import type { DiffGap } from "./context"

export type DiffRowKind = "hunk" | "add" | "del" | "ctx" | "other"

export interface DiffDisplayRow {
  /** 0-based line index into the file's unified diff text (matches BriefStep.rows & DiffChunk.ranges). */
  rowIndex: number
  kind: DiffRowKind
  oldLine: number | null
  newLine: number | null
  /** Raw line without leading +/-/space for code rows; full header for hunk rows. */
  content: string
  /** For hunk headers: the `@@ -a,b +c,d @@` portion. */
  hunkRange?: string
  /** For hunk headers: the optional function/section context after the second `@@`. */
  hunkSection?: string
  /** True for synthesized hunk headers inside a chunked view. */
  synthetic?: boolean
  /** On a heading: the lines left out above it, or after the last part. */
  gap?: DiffGap
}

export interface ParsedDiff {
  lines: string[]
  kind: ("preamble" | DiffRowKind)[]
  oldAt: number[]
  newAt: number[]
  section: string[]
  hunk: number[]
  preambleEnd: number
  end: number
  displayRows: DiffDisplayRow[]
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/

/**
 * Parses a unified diff while preserving exact 0-based line indexes (`rowIndex`)
 * so walkthrough step row ranges (`BriefStep.rows`) and `DiffChunk.ranges` align 1:1.
 */
export function parseDiff(diff: string): ParsedDiff {
  const lines = diff.split("\n")
  let end = lines.length
  while (end > 0 && lines[end - 1] === "") end--

  const kind: ("preamble" | DiffRowKind)[] = []
  const oldAt: number[] = []
  const newAt: number[] = []
  const section: string[] = []
  const hunk: number[] = []
  const displayRows: DiffDisplayRow[] = []

  let oldLine = 0
  let newLine = 0
  let sec = ""
  let h = -1
  let preambleEnd = end

  for (let i = 0; i < end; i++) {
    const line = lines[i] ?? ""
    const match = line.match(HUNK_RE)
    let rowKind: "preamble" | DiffRowKind

    if (match) {
      if (h === -1) preambleEnd = i
      h++
      oldLine = Number(match[1])
      newLine = Number(match[2])
      sec = (match[3] ?? "").trim()
      rowKind = "hunk"
    } else if (h === -1) {
      rowKind = "preamble"
    } else if (line.startsWith("+")) {
      rowKind = "add"
    } else if (line.startsWith("-")) {
      rowKind = "del"
    } else if (line.startsWith(" ")) {
      rowKind = "ctx"
    } else {
      rowKind = "other"
    }

    kind.push(rowKind)
    oldAt.push(oldLine)
    newAt.push(newLine)
    section.push(sec)
    hunk.push(h)

    if (rowKind === "hunk") {
      const headerEnd = line.indexOf("@@", 2)
      const rangePart = headerEnd >= 0 ? line.slice(0, headerEnd + 2) : line
      displayRows.push({
        rowIndex: i,
        kind: "hunk",
        oldLine: null,
        newLine: null,
        content: line,
        hunkRange: rangePart,
        hunkSection: sec,
      })
    } else if (rowKind === "del") {
      displayRows.push({
        rowIndex: i,
        kind: "del",
        oldLine,
        newLine: null,
        content: line.slice(1),
      })
      oldLine++
    } else if (rowKind === "add") {
      displayRows.push({
        rowIndex: i,
        kind: "add",
        oldLine: null,
        newLine,
        content: line.slice(1),
      })
      newLine++
    } else if (rowKind === "ctx") {
      displayRows.push({
        rowIndex: i,
        kind: "ctx",
        oldLine,
        newLine,
        content: line.slice(1),
      })
      oldLine++
      newLine++
    } else if (rowKind === "other") {
      displayRows.push({
        rowIndex: i,
        kind: "other",
        oldLine: null,
        newLine: null,
        content: line,
      })
    }
  }

  return { lines, kind, oldAt, newAt, section, hunk, preambleEnd, end, displayRows }
}

export interface ChunkRowsResult {
  rows: DiffDisplayRow[]
  hasPairedReplacement: boolean
}

function buildGroupHeader(p: ParsedDiff, indices: number[]): { hunkRange: string; hunkSection: string } {
  let oldStart: number | undefined
  let newStart: number | undefined
  let oldCount = 0
  let newCount = 0
  for (const idx of indices) {
    const k = p.kind[idx]
    if (k === "del" || k === "ctx") {
      oldStart ??= p.oldAt[idx]
      oldCount++
    }
    if (k === "add" || k === "ctx") {
      newStart ??= p.newAt[idx]
      newCount++
    }
  }
  const first = indices[0] ?? 0
  const o = oldStart ?? Math.max(0, (p.oldAt[first] ?? 1) - 1)
  const n = newStart ?? Math.max(0, (p.newAt[first] ?? 1) - 1)
  const sec = p.section[first] ?? ""
  return {
    hunkRange: `@@ -${o},${oldCount} +${n},${newCount} @@`,
    hunkSection: sec,
  }
}

/**
 * Extracts display rows for a single `DiffChunk` in presentation order.
 * Contiguous ranges and paired replacement slices (`del` slice followed by its
 * non-contiguous `add` slice in the same hunk) stay grouped under one hunk header.
 */
export function extractChunkRows(parsed: ParsedDiff, chunk: DiffChunk): ChunkRowsResult {
  const groups: number[][] = []
  let hasPairedReplacement = false

  const pushRange = (range: [number, number], continueGroup: boolean) => {
    let open = continueGroup && groups.length > 0
    for (let i = range[0]; i < range[1] && i < parsed.end; i++) {
      if (parsed.kind[i] === "hunk" || parsed.kind[i] === "preamble") {
        open = false
        continue
      }
      if (!open) {
        groups.push([])
        open = true
      }
      groups[groups.length - 1]!.push(i)
    }
  }

  let prevEnd = -1
  let prevHunk = -2
  for (const range of chunk.ranges) {
    const [start, end] = range
    if (start >= end || start >= parsed.end) continue
    const contiguous = start === prevEnd
    const pairedHalf =
      !contiguous && prevEnd !== -1 && parsed.kind[start] === "add" && parsed.kind[prevEnd - 1] === "del" && parsed.hunk[start] === prevHunk
    if (pairedHalf) hasPairedReplacement = true
    const startsHunk = parsed.kind[start] === "hunk"
    pushRange(range, (contiguous && !startsHunk) || pairedHalf)
    prevEnd = end
    prevHunk = parsed.hunk[Math.min(end - 1, parsed.end - 1)] ?? -2
  }

  const rows: DiffDisplayRow[] = []
  for (const group of groups) {
    if (group.length === 0) continue
    const { hunkRange, hunkSection } = buildGroupHeader(parsed, group)
    rows.push({
      rowIndex: -(group[0]! + 1),
      kind: "hunk",
      oldLine: null,
      newLine: null,
      content: hunkSection ? `${hunkRange} ${hunkSection}` : hunkRange,
      hunkRange,
      hunkSection,
      synthetic: true,
    })
    for (const idx of group) {
      const k = parsed.kind[idx]
      const raw = parsed.lines[idx] ?? ""
      if (k === "del") {
        rows.push({ rowIndex: idx, kind: "del", oldLine: parsed.oldAt[idx] ?? null, newLine: null, content: raw.slice(1) })
      } else if (k === "add") {
        rows.push({ rowIndex: idx, kind: "add", oldLine: null, newLine: parsed.newAt[idx] ?? null, content: raw.slice(1) })
      } else if (k === "ctx") {
        rows.push({
          rowIndex: idx,
          kind: "ctx",
          oldLine: parsed.oldAt[idx] ?? null,
          newLine: parsed.newAt[idx] ?? null,
          content: raw.slice(1),
        })
      } else if (k === "other") {
        rows.push({ rowIndex: idx, kind: "other", oldLine: null, newLine: null, content: raw })
      }
    }
  }

  return { rows, hasPairedReplacement }
}

// ------------------------------------------------------------------ safe syntax tokenizer

export type TokenKind = "plain" | "k" | "s" | "c" | "f" | "t"

export interface CodeToken {
  kind: TokenKind
  text: string
}

const KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "let",
  "loop",
  "match",
  "mod",
  "mut",
  "new",
  "null",
  "of",
  "package",
  "private",
  "protected",
  "pub",
  "public",
  "readonly",
  "return",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "trait",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "use",
  "var",
  "void",
  "where",
  "while",
  "yield",
  "def",
  "None",
  "True",
  "False",
  "elif",
  "except",
  "lambda",
  "pass",
  "raise",
  "with",
  "as",
])

const TOKEN_RE = /(\/\/.*$|#.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g

/** The patterns above are quadratic on unclosed comments and quotes; minified lines are long. */
const MAX_HIGHLIGHT = 2_000

/**
 * Lightweight, dependency-free syntax tokenizer producing plain text spans
 * mapped to `.tok-k`, `.tok-s`, `.tok-c`, `.tok-f`, `.tok-t`.
 * Safe for untrusted diff content (§4.8): never emits HTML.
 */
export function tokenizeCode(code: string, filePath?: string): CodeToken[] {
  if (!code) return []
  if (code.length > MAX_HIGHLIGHT) return [{ kind: "plain", text: code }]
  const isHashCommentLang = Boolean(filePath && /\.(py|sh|bash|zsh|yaml|yml|toml|rb|dockerfile)$/i.test(filePath))
  const tokens: CodeToken[] = []
  const push = (kind: TokenKind, text: string) => {
    if (!text) return
    const prev = tokens[tokens.length - 1]
    if (kind === "plain" && prev?.kind === "plain") {
      prev.text += text
    } else {
      tokens.push({ kind, text })
    }
  }
  let lastIndex = 0
  TOKEN_RE.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = TOKEN_RE.exec(code)) !== null) {
    const start = match.index
    const value = match[0]

    if (value.startsWith("#") && !isHashCommentLang) {
      continue
    }

    if (start > lastIndex) {
      push("plain", code.slice(lastIndex, start))
    }

    let kind: TokenKind = "plain"
    if (value.startsWith("//") || value.startsWith("/*") || (value.startsWith("#") && isHashCommentLang)) {
      kind = "c"
    } else if (value.startsWith('"') || value.startsWith("'") || value.startsWith("`")) {
      kind = "s"
    } else if (KEYWORDS.has(value)) {
      kind = "k"
    } else if (/^[A-Z][A-Za-z0-9_$]*$/.test(value)) {
      kind = "t"
    } else {
      const nextChar = code[start + value.length]
      if (nextChar === "(") {
        kind = "f"
      }
    }

    push(kind, value)
    lastIndex = start + value.length
  }

  if (lastIndex < code.length) {
    push("plain", code.slice(lastIndex))
  }

  return tokens
}

/** Checks whether a 0-based `rowIndex` falls within any inclusive `[from, to]` range. */
export function isRowInRanges(rowIndex: number, ranges: ReadonlyArray<[number, number]> | undefined): boolean {
  if (!ranges || ranges.length === 0 || rowIndex < 0) return false
  for (const [from, to] of ranges) {
    if (rowIndex >= from && rowIndex <= to) return true
  }
  return false
}
