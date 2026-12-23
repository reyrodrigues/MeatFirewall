import type { Brief, FileRow } from "@meatfirewall/shared"
import type { SeverityLevel } from "../../components"

export interface CategorizedFiles {
  /** Files that require human review, ordered by reviewOrder (least severe first). */
  needsReview: FileRow[]
  /** Pure moves (renamed with 0 additions and 0 deletions), grouped together (§6 #9). */
  movedFiles: FileRow[]
  /** Other low-touch files (lockfiles, binaries, generated files), shown last. */
  lowTouchFiles: FileRow[]
}

export interface FileCounts {
  totalFiles: number
  needsReviewCount: number
  /** Files in needsReview that have a non-stale verdict or are marked reviewed without a stale verdict. */
  reviewedCount: number
  staleVerdictCount: number
  movedCount: number
  lowTouchCount: number
  totalAdditions: number
  totalDeletions: number
  lowTouchAdditions: number
  lowTouchDeletions: number
}

/**
 * Resolve the severity level (0..5) for a file row, given its optional brief.
 * Returns undefined when the file needs review and has not been briefed yet for its current diff.
 */
export function getFileSeverity(file: FileRow, brief?: Brief): SeverityLevel | undefined {
  if (file.pureRename || file.lowTouch) return 0
  if (!brief || brief.error || brief.diffHash !== file.diffHash) return undefined
  if (brief.lowTouch) return 0
  const clamped = Math.max(0, Math.min(5, Math.round(brief.severity)))
  return clamped as SeverityLevel
}

/**
 * Whether a file counts as completed/reviewed for the progress counter.
 * Per §5.4, a stale verdict ("Changed since your verdict") needs a new verdict and does not count as done.
 */
export function isFileReviewed(file: FileRow): boolean {
  if (file.verdictStale) return false
  if (file.verdict) return true
  return file.reviewed
}

/**
 * Computes live review order matching `packages/core/src/server/order.ts`:
 * least severe first, unbriefed/stale-hash files in the middle (2.5), low-touch/pureRename last (100).
 * Ties: smaller change first (`additions + deletions`), then original PR file order.
 * `priority` replaces severity where the model ranked the files: most important first.
 */
export function computeReviewOrder(
  files: ReadonlyArray<FileRow>,
  briefsByPath: ReadonlyMap<string, Brief>,
  priority: readonly string[] = [],
): string[] {
  const place = new Map(priority.map((p, i) => [p, i]))
  const last = Math.max(100, place.size + 1)
  const rankOf = (f: FileRow): number => {
    if (f.pureRename || f.lowTouch) return last
    if (place.size) return place.get(f.path) ?? place.size
    const b = briefsByPath.get(f.path)
    if (!b || b.error || b.diffHash !== f.diffHash) return 2.5
    return b.lowTouch ? 100 : b.severity
  }
  return files
    .map((f, i) => ({ f, i, rank: rankOf(f), size: f.additions + f.deletions }))
    .sort((a, b) => a.rank - b.rank || a.size - b.size || a.i - b.i)
    .map(({ f }) => f.path)
}

/**
 * Order files matching `packages/core/src/server/order.ts` (`reviewOrder`):
 * least severe first, unbriefed files in the middle (2.5), low-touch last.
 * Ties: smaller change first, then original PR order.
 *
 * When `preferredOrder` (from `briefs.get` or `prs.get`) is supplied, its ordering
 * is respected for known paths, with any remaining files sorted by the same fallback rule.
 */
export function orderReviewFiles(
  files: ReadonlyArray<FileRow>,
  briefsByPath: ReadonlyMap<string, Brief> = new Map(),
  preferredOrder?: ReadonlyArray<string>,
): CategorizedFiles {
  const indexByPath = new Map<string, number>()
  if (preferredOrder && preferredOrder.length > 0) {
    preferredOrder.forEach((p, i) => indexByPath.set(p, i))
  }

  const originalIndex = new Map<string, number>()
  files.forEach((f, i) => originalIndex.set(f.path, i))

  const rankOf = (f: FileRow): number => {
    if (f.pureRename || f.lowTouch) return 100
    const b = briefsByPath.get(f.path)
    if (!b || b.error || b.diffHash !== f.diffHash) return 2.5
    return b.lowTouch ? 100 : b.severity
  }

  const compare = (a: FileRow, b: FileRow): number => {
    const ai = indexByPath.get(a.path)
    const bi = indexByPath.get(b.path)
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1

    const rankDiff = rankOf(a) - rankOf(b)
    if (rankDiff !== 0) return rankDiff
    const sizeDiff = a.additions + a.deletions - (b.additions + b.deletions)
    if (sizeDiff !== 0) return sizeDiff
    return (originalIndex.get(a.path) ?? 0) - (originalIndex.get(b.path) ?? 0)
  }

  const needsReview: FileRow[] = []
  const movedFiles: FileRow[] = []
  const lowTouchFiles: FileRow[] = []

  for (const file of files) {
    if (file.pureRename) {
      movedFiles.push(file)
    } else if (file.lowTouch) {
      lowTouchFiles.push(file)
    } else {
      needsReview.push(file)
    }
  }

  needsReview.sort(compare)
  movedFiles.sort(compare)
  lowTouchFiles.sort(compare)

  return { needsReview, movedFiles, lowTouchFiles }
}

/** Case-insensitive substring filter matching current path or previous path (for moves). */
export function filterFiles(files: ReadonlyArray<FileRow>, query: string): FileRow[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...files]
  return files.filter(
    (f) =>
      f.path.toLowerCase().includes(q) ||
      (f.previousPath !== null && f.previousPath.toLowerCase().includes(q)),
  )
}

/** Always compute counts from actual file data (never hardcoded sample numbers per §7.1). */
export function computeFileCounts(files: ReadonlyArray<FileRow>): FileCounts {
  let needsReviewCount = 0
  let reviewedCount = 0
  let staleVerdictCount = 0
  let movedCount = 0
  let lowTouchCount = 0
  let totalAdditions = 0
  let totalDeletions = 0
  let lowTouchAdditions = 0
  let lowTouchDeletions = 0

  for (const f of files) {
    totalAdditions += f.additions
    totalDeletions += f.deletions
    if (f.pureRename) {
      movedCount++
    } else if (f.lowTouch) {
      lowTouchCount++
      lowTouchAdditions += f.additions
      lowTouchDeletions += f.deletions
    } else {
      needsReviewCount++
      if (f.verdictStale) staleVerdictCount++
      if (isFileReviewed(f)) reviewedCount++
    }
  }

  return {
    totalFiles: files.length,
    needsReviewCount,
    reviewedCount,
    staleVerdictCount,
    movedCount,
    lowTouchCount,
    totalAdditions,
    totalDeletions,
    lowTouchAdditions,
    lowTouchDeletions,
  }
}
