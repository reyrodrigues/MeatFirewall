import { describe, expect, it } from "vitest"
import { chunkDiff } from "../../bridge/mock/chunks"
import { fillerHunk, unifiedDiff } from "../../bridge/mock/diff"
import { extractChunkRows, isRowInRanges, parseDiff, tokenizeCode } from "./parseDiff"

describe("parseDiff", () => {
  it("preserves exact 0-based rowIndex aligned with diff lines and hunk line numbers", () => {
    const diff = unifiedDiff("src/example.ts", [
      {
        oldStart: 10,
        section: "export function demo()",
        lines: [
          " const a = 1",
          "-const b = 2",
          "+const b = 3",
          "+const c = 4",
          " return a + b",
        ],
      },
    ])

    const parsed = parseDiff(diff)
    const rawLines = diff.split("\n")

    // Preamble is lines 0..2 (diff --git, ---, +++), first hunk is index 3.
    expect(parsed.preambleEnd).toBe(3)
    expect(parsed.displayRows[0]).toMatchObject({
      rowIndex: 3,
      kind: "hunk",
      hunkRange: "@@ -10,3 +10,4 @@",
      hunkSection: "export function demo()",
    })
    expect(rawLines[3]).toContain("@@ -10,3 +10,4 @@")

    const delRow = parsed.displayRows.find((r) => r.kind === "del")
    expect(delRow).toMatchObject({ rowIndex: 5, oldLine: 11, newLine: null, content: "const b = 2" })

    const addRows = parsed.displayRows.filter((r) => r.kind === "add")
    expect(addRows).toHaveLength(2)
    expect(addRows[0]).toMatchObject({ rowIndex: 6, oldLine: null, newLine: 11, content: "const b = 3" })
    expect(addRows[1]).toMatchObject({ rowIndex: 7, oldLine: null, newLine: 12, content: "const c = 4" })
  })

  it("extracts paired replacement slices into a single hunk group with hasPairedReplacement=true", () => {
    // 180 deletions + 180 additions exceeds MAX_CHUNK_ROWS (200), forcing paired replacement slicing.
    const diff = unifiedDiff("src/large.ts", [fillerHunk(1, "bigReplace", 180, 180)])
    const parsed = parseDiff(diff)
    const { chunks } = chunkDiff(diff)

    expect(chunks.length).toBeGreaterThan(1)
    const pairedChunk = chunks.find((c) => c.ranges.length >= 2)
    expect(pairedChunk).toBeDefined()

    const extracted = extractChunkRows(parsed, pairedChunk!)
    expect(extracted.hasPairedReplacement).toBe(true)
    expect(extracted.rows.some((r) => r.kind === "del")).toBe(true)
    expect(extracted.rows.some((r) => r.kind === "add")).toBe(true)
    // Deletions appear before additions in the paired slice.
    const firstDel = extracted.rows.findIndex((r) => r.kind === "del")
    const firstAdd = extracted.rows.findIndex((r) => r.kind === "add")
    expect(firstDel).toBeGreaterThan(0)
    expect(firstAdd).toBeGreaterThan(firstDel)
  })

  it("matches inclusive step row ranges", () => {
    expect(isRowInRanges(5, [[5, 8]])).toBe(true)
    expect(isRowInRanges(8, [[5, 8]])).toBe(true)
    expect(isRowInRanges(4, [[5, 8]])).toBe(false)
    expect(isRowInRanges(-1, [[0, 10]])).toBe(false)
  })

  it("tokenizes code safely without emitting HTML for untrusted content", () => {
    const tokens = tokenizeCode(`const x = "<script>alert(1)</script>" // comment`, "src/app.ts")
    expect(tokens.some((t) => t.kind === "k" && t.text === "const")).toBe(true)
    expect(tokens.some((t) => t.kind === "s" && t.text === '"<script>alert(1)</script>"')).toBe(true)
    expect(tokens.some((t) => t.kind === "c" && t.text === "// comment")).toBe(true)
    // Concatenated token text must equal original code verbatim.
    expect(tokens.map((t) => t.text).join("")).toBe(`const x = "<script>alert(1)</script>" // comment`)
    // Adjacent plain tokens are coalesced to avoid unnecessary DOM nodes.
    for (let i = 1; i < tokens.length; i++) {
      expect(tokens[i - 1]!.kind === "plain" && tokens[i]!.kind === "plain").toBe(false)
    }
  })
})
