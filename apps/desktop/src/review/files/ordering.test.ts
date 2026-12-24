import { describe, expect, it } from "vitest"
import type { Brief, FileRow } from "@meatfirewall/shared"
import { computeFileCounts, filterFiles, getFileSeverity, isFileReviewed, orderReviewFiles } from "./ordering"

function makeFile(overrides: Partial<FileRow> & { path: string }): FileRow {
  return {
    previousPath: null,
    status: "modified",
    additions: 10,
    deletions: 2,
    hasDiff: true,
    sessionCount: 1,
    large: false,
    pureRename: false,
    lowTouch: false,
    lowTouchReason: null,
    diffHash: "hash-1",
    reviewed: false,
    verdict: null,
    verdictStale: false,
    progress: null,
    ...overrides,
  }
}

function makeBrief(path: string, severity: number, overrides: Partial<Brief> = {}): Brief {
  return {
    v: 2,
    path,
    lowTouch: severity === 0,
    severity,
    title: `Brief for ${path}`,
    what: "what",
    why: "why",
    intent: "matches",
    concerns: [],
    steps: [],
    sessions: [],
    diffHash: "hash-1",
    origin: "local",
    createdAt: 1,
    ...overrides,
  }
}

describe("orderReviewFiles & counts", () => {
  it("orders needsReview least-severe-first, puts unbriefed in the middle, and separates moves & low-touch", () => {
    const files: FileRow[] = [
      makeFile({ path: "src/critical.ts", additions: 50, deletions: 10 }),
      makeFile({ path: "bun.lock", lowTouch: true, lowTouchReason: "Lockfile", additions: 200, deletions: 50 }),
      makeFile({ path: "src/unbriefed.ts", additions: 20, deletions: 5 }),
      makeFile({
        path: "src/new/moved.ts",
        previousPath: "src/old/moved.ts",
        status: "renamed",
        pureRename: true,
        lowTouch: true,
        additions: 0,
        deletions: 0,
      }),
      makeFile({ path: "src/trivial.ts", additions: 4, deletions: 1 }),
      makeFile({ path: "src/moderate-big.ts", additions: 80, deletions: 20 }),
      makeFile({ path: "src/moderate-small.ts", additions: 12, deletions: 3 }),
    ]

    const briefs = new Map<string, Brief>([
      ["src/critical.ts", makeBrief("src/critical.ts", 5)],
      ["src/trivial.ts", makeBrief("src/trivial.ts", 1)],
      ["src/moderate-big.ts", makeBrief("src/moderate-big.ts", 3)],
      ["src/moderate-small.ts", makeBrief("src/moderate-small.ts", 3)],
    ])

    const { needsReview, movedFiles, lowTouchFiles } = orderReviewFiles(files, briefs)

    expect(needsReview.map((f) => f.path)).toEqual([
      "src/trivial.ts",
      "src/unbriefed.ts",
      "src/moderate-small.ts",
      "src/moderate-big.ts",
      "src/critical.ts",
    ])
    expect(movedFiles.map((f) => f.path)).toEqual(["src/new/moved.ts"])
    expect(lowTouchFiles.map((f) => f.path)).toEqual(["bun.lock"])
  })

  it("respects preferredOrder from core when supplied", () => {
    const files = [makeFile({ path: "a.ts" }), makeFile({ path: "b.ts" }), makeFile({ path: "c.ts" })]
    const { needsReview } = orderReviewFiles(files, new Map(), ["c.ts", "a.ts", "b.ts"])
    expect(needsReview.map((f) => f.path)).toEqual(["c.ts", "a.ts", "b.ts"])
  })

  it("computes real counts and excludes stale verdicts from reviewedCount (§5.4, §7.1)", () => {
    const files: FileRow[] = [
      makeFile({ path: "a.ts", additions: 10, deletions: 2, reviewed: true, verdict: { verdict: "approved", at: 1, diffHash: "hash-1" } }),
      makeFile({
        path: "b.ts",
        additions: 5,
        deletions: 1,
        reviewed: true,
        verdict: { verdict: "approved", at: 1, diffHash: "old" },
        verdictStale: true,
      }),
      makeFile({ path: "c.ts", additions: 3, deletions: 0, reviewed: false }),
      makeFile({
        path: "moved.ts",
        previousPath: "old.ts",
        status: "renamed",
        pureRename: true,
        lowTouch: true,
        additions: 0,
        deletions: 0,
      }),
      makeFile({ path: "bun.lock", lowTouch: true, additions: 100, deletions: 40 }),
    ]

    const counts = computeFileCounts(files)
    expect(counts).toEqual({
      totalFiles: 5,
      needsReviewCount: 3,
      reviewedCount: 1,
      staleVerdictCount: 1,
      movedCount: 1,
      lowTouchCount: 1,
      totalAdditions: 118,
      totalDeletions: 43,
      lowTouchAdditions: 100,
      lowTouchDeletions: 40,
    })
    expect(isFileReviewed(files[0]!)).toBe(true)
    expect(isFileReviewed(files[1]!)).toBe(false)
  })

  it("filters by both current path and previousPath case-insensitively", () => {
    const files: FileRow[] = [
      makeFile({ path: "src/reviewer.ts" }),
      makeFile({ path: "src/shared/paths.ts", previousPath: "src/legacy-paths.ts", pureRename: true, lowTouch: true }),
    ]
    expect(filterFiles(files, "REVIEWER").map((f) => f.path)).toEqual(["src/reviewer.ts"])
    expect(filterFiles(files, "legacy-paths").map((f) => f.path)).toEqual(["src/shared/paths.ts"])
    expect(filterFiles(files, "   ")).toHaveLength(2)
  })

  it("resolves severity 0 for low-touch/moves and undefined when brief hash mismatches", () => {
    const f = makeFile({ path: "src/a.ts", diffHash: "new-hash" })
    expect(getFileSeverity(f, makeBrief("src/a.ts", 3, { diffHash: "old-hash" }))).toBeUndefined()
    expect(getFileSeverity(f, makeBrief("src/a.ts", 3, { diffHash: "new-hash" }))).toBe(3)
    expect(getFileSeverity(makeFile({ path: "bun.lock", lowTouch: true }))).toBe(0)
  })
})
