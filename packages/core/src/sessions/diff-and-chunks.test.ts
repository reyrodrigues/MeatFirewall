import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DiffChunk, PRFile } from "@meatfirewall/shared"
import { changedLines, chunkDiff, chunkText, diffHash, diffTools, fileDiff } from "./index.ts"

const SRC_DIR = path.resolve(import.meta.dir, "../../../../src")
const legacyChunks = (await import(path.join(SRC_DIR, "chunks.ts"))) as {
  chunkDiff(diff: string): { preambleEnd: number; chunks: DiffChunk[] }
  chunkText(diff: string, preambleEnd: number, chunk: Pick<DiffChunk, "ranges">): string
  changedLines(diffText: string): { added: Set<string>; removed: Set<string> }
}
const { fileDiff: legacyFileDiff } = (await import(path.join(SRC_DIR, "github.ts"))) as {
  fileDiff(file: PRFile, chunks: Record<string, string>): string | undefined
}
const { diffHashFor: legacyDiffHashFor } = (await import(path.join(SRC_DIR, "prereview.ts"))) as {
  diffHashFor(f: PRFile, diff: string | undefined): string
}

/**
 * Apply a single unified diff chunk (which may contain multiple @@ hunks) to
 * an array of lines (1-based line numbers in @@ headers).
 *
 * Because paired-split chunks represent slices of a single large replacement
 * block, each chunk's @@ header carries line offsets from the original diff
 * (oldStart/newStart). When applying chunks sequentially in order, we track the
 * cumulative line delta from earlier chunks so each hunk lands at its exact
 * shifted position.
 */
function applyUnifiedDiff(originalLines: string[], unifiedDiff: string, delta: { offset: number }): string[] {
  const lines = originalLines.slice()
  const diffLines = unifiedDiff.split("\n")
  let i = 0
  while (i < diffLines.length) {
    const line = diffLines[i] ?? ""
    const m = line.match(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/)
    if (!m) {
      i++
      continue
    }
    const oldStart = Number(m[1])
    const oldCount = Number(m[2])
    i++
    const hunkLines: string[] = []
    while (i < diffLines.length) {
      const l = diffLines[i] ?? ""
      if (l.startsWith("@@ ") || l.startsWith("diff --git ")) break
      if (l.startsWith("\\ ")) {
        i++
        continue
      }
      hunkLines.push(l)
      i++
    }
    // In unified diff, oldStart === 0 when inserting into an empty file (shifted by delta.offset for subsequent chunks).
    // For insertions after line oldStart (oldCount === 0, oldStart > 0), insert at index oldStart + delta.offset.
    const pos = oldCount === 0 ? oldStart + delta.offset : oldStart - 1 + delta.offset
    const expectedOld: string[] = []
    const replacement: string[] = []
    for (const hl of hunkLines) {
      if (hl.startsWith(" ")) {
        expectedOld.push(hl.slice(1))
        replacement.push(hl.slice(1))
      } else if (hl.startsWith("-")) {
        expectedOld.push(hl.slice(1))
      } else if (hl.startsWith("+")) {
        replacement.push(hl.slice(1))
      }
    }
    const actualSlice = lines.slice(pos, pos + expectedOld.length)
    expect(actualSlice).toEqual(expectedOld)
    lines.splice(pos, expectedOld.length, ...replacement)
    delta.offset += replacement.length - expectedOld.length
  }
  return lines
}

function makeGitDiff(oldLines: string[], newLines: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mf-1c-diff-"))
  try {
    const a = path.join(dir, "a.txt")
    const b = path.join(dir, "b.txt")
    writeFileSync(a, oldLines.length ? `${oldLines.join("\n")}\n` : "")
    writeFileSync(b, newLines.length ? `${newLines.join("\n")}\n` : "")
    const proc = Bun.spawnSync(["git", "diff", "--no-index", "--unified=3", a, b])
    return proc.stdout.toString("utf8")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Deterministic PRNG (Mulberry32) for reproducible property tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe("diffTools parity with legacy src/", () => {
  const files: PRFile[] = [
    { path: "src/a.ts", status: "modified", additions: 3, deletions: 1, patch: "@@ -1,2 +1,4 @@\n-old\n+new\n+a\n+b" },
    { path: "src/added.ts", status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+hello\n+world" },
    { path: "src/deleted.ts", status: "removed", additions: 0, deletions: 2, patch: "@@ -1,2 +0,0 @@\n-bye\n-world" },
    { path: "src/new.ts", previousPath: "src/old.ts", status: "renamed", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-x\n+y" },
    { path: "src/binary.png", status: "modified", additions: 0, deletions: 0 },
  ]

  const diffs: Record<string, string> = {
    "src/a.ts": "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,4 @@\n-old\n+new\n+a\n+b",
  }

  test("fileDiff and diffHash are byte-identical to src/github.ts and src/prereview.ts", () => {
    for (const f of files) {
      const actualDiff = diffTools.fileDiff(f, diffs)
      const expectedDiff = legacyFileDiff(f, diffs)
      expect(actualDiff).toBe(expectedDiff)

      const actualHash = diffTools.diffHash(f, actualDiff)
      const expectedHash = legacyDiffHashFor(f, expectedDiff)
      expect(actualHash).toBe(expectedHash)
      expect(actualHash).toHaveLength(16)
    }
    expect(fileDiff(files[0]!, diffs)).toBe(diffs["src/a.ts"])
    expect(diffHash(files[4]!, undefined)).toBe(legacyDiffHashFor(files[4]!, undefined))
  })

  test("diffHash uses file.sha when diff is absent (binary/oversized) while preserving diff parity when present", () => {
    const binV1: PRFile = { path: "assets/logo.png", status: "modified", additions: 0, deletions: 0, sha: "aaaa1111" }
    const binV2: PRFile = { path: "assets/logo.png", status: "modified", additions: 0, deletions: 0, sha: "bbbb2222" }
    const binNoSha: PRFile = { path: "assets/logo.png", status: "modified", additions: 0, deletions: 0 }

    const h1 = diffTools.diffHash(binV1, undefined)
    const h2 = diffTools.diffHash(binV2, undefined)
    const hEmpty = diffTools.diffHash(binNoSha, undefined)
    expect(h1).toHaveLength(16)
    expect(h2).toHaveLength(16)
    expect(h1).not.toBe(h2)
    expect(h1).not.toBe(hEmpty)
    expect(hEmpty).toBe(legacyDiffHashFor(binNoSha, undefined))

    // When a real diff is present, file.sha does not alter the hash (byte-identical to plugin)
    const textWithSha: PRFile = { ...files[0]!, sha: "cccc3333" }
    expect(diffTools.diffHash(textWithSha, diffs["src/a.ts"])).toBe(legacyDiffHashFor(files[0]!, diffs["src/a.ts"]))
  })

  test("chunkDiff and chunkText match src/chunks.ts on large multi-hunk and paired-rewrite diffs", () => {
    const oldLines = Array.from({ length: 650 }, (_, i) => `old line ${i + 1}`)
    const newLines = oldLines.slice()
    // Small hunk near top
    newLines[5] = "modified line 6"
    // Large rewrite block in the middle (> MAX_CHUNK_ROWS = 200)
    newLines.splice(100, 260, ...Array.from({ length: 280 }, (_, i) => `rewritten line ${i + 1}`))
    // Another small hunk near bottom
    newLines[newLines.length - 10] = "modified near bottom"

    const diff = makeGitDiff(oldLines, newLines)
    const legacy = legacyChunks.chunkDiff(diff)
    const modern = chunkDiff(diff)
    expect(modern).toEqual(legacy)
    expect(modern.chunks.length).toBeGreaterThan(2)

    for (let idx = 0; idx < modern.chunks.length; idx++) {
      const modernText = chunkText(diff, modern.preambleEnd, modern.chunks[idx]!)
      const legacyText = legacyChunks.chunkText(diff, legacy.preambleEnd, legacy.chunks[idx]!)
      expect(modernText).toBe(legacyText)
    }
  })

  test("changedLines preserves exact added and removed line sets from src/chunks.ts", () => {
    const sampleDiff = [
      "diff --git a/f.ts b/f.ts",
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,3 +1,3 @@",
      " context",
      "-  const a = 1",
      "+  const a = 2",
      "-  --count",
      "+  ++count",
    ].join("\n")

    const legacy = legacyChunks.changedLines(sampleDiff)
    const modern = changedLines(sampleDiff)
    const added = new Set(modern.filter((l) => l.startsWith("+ ")).map((l) => l.slice(2)))
    const removed = new Set(modern.filter((l) => l.startsWith("- ")).map((l) => l.slice(2)))
    expect(added).toEqual(legacy.added)
    expect(removed).toEqual(legacy.removed)
  })
})

describe("chunkDiff property test: applying chunks in order rebuilds the target file (§6 #10)", () => {
  test("rebuilds pure additions, pure deletions, large paired rewrites, and multi-hunk edits", () => {
    const cases: { name: string; oldLines: string[]; newLines: string[] }[] = [
      {
        name: "large pure addition (550 lines)",
        oldLines: [],
        newLines: Array.from({ length: 550 }, (_, i) => `added ${i + 1}`),
      },
      {
        name: "large pure deletion (550 lines)",
        oldLines: Array.from({ length: 550 }, (_, i) => `deleted ${i + 1}`),
        newLines: [],
      },
      {
        name: "large paired replacement (320 deleted, 410 added)",
        oldLines: Array.from({ length: 400 }, (_, i) => `orig ${i + 1}`),
        newLines: [
          ...Array.from({ length: 40 }, (_, i) => `orig ${i + 1}`),
          ...Array.from({ length: 410 }, (_, i) => `repl ${i + 1}`),
          ...Array.from({ length: 40 }, (_, i) => `orig ${361 + i}`),
        ],
      },
      {
        name: "many small hunks packed across multiple chunks",
        oldLines: Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`),
        newLines: Array.from({ length: 1200 }, (_, i) => (i % 15 === 0 ? `changed ${i + 1}` : `line ${i + 1}`)),
      },
    ]

    for (const tc of cases) {
      const diff = makeGitDiff(tc.oldLines, tc.newLines)
      const { preambleEnd, chunks } = chunkDiff(diff)
      expect(chunks.length).toBeGreaterThan(0)

      let current = tc.oldLines.slice()
      const delta = { offset: 0 }
      for (const ch of chunks) {
        const text = chunkText(diff, preambleEnd, ch)
        current = applyUnifiedDiff(current, text, delta)
      }
      expect(current).toEqual(tc.newLines)
    }
  })

  test("deterministic fuzzing across 25 random files with mixed edits and large blocks", () => {
    const rand = mulberry32(0x1c5eed)
    for (let trial = 0; trial < 25; trial++) {
      const baseLen = 80 + Math.floor(rand() * 520)
      const oldLines = Array.from({ length: baseLen }, (_, i) => `t${trial}_line_${i}`)
      const newLines: string[] = []
      let i = 0
      while (i < oldLines.length) {
        const r = rand()
        if (r < 0.72) {
          newLines.push(oldLines[i]!)
          i++
        } else if (r < 0.82) {
          // Delete a block
          const delCount = 1 + Math.floor(rand() * 25)
          i += delCount
        } else if (r < 0.92) {
          // Insert a block
          const addCount = 1 + Math.floor(rand() * 35)
          for (let k = 0; k < addCount; k++) newLines.push(`t${trial}_ins_${i}_${k}`)
        } else {
          // Replace a potentially huge block (triggers paired splitting)
          const delCount = 5 + Math.floor(rand() * 140)
          const addCount = 5 + Math.floor(rand() * 160)
          for (let k = 0; k < addCount; k++) newLines.push(`t${trial}_rep_${i}_${k}`)
          i += delCount
        }
      }
      if (oldLines.join("\n") === newLines.join("\n")) {
        newLines.push(`t${trial}_extra`)
      }

      const diff = makeGitDiff(oldLines, newLines)
      const { preambleEnd, chunks } = chunkDiff(diff)
      let current = oldLines.slice()
      const delta = { offset: 0 }
      for (const ch of chunks) {
        const text = chunkText(diff, preambleEnd, ch)
        current = applyUnifiedDiff(current, text, delta)
      }
      expect(current).toEqual(newLines)
    }
  })
})
