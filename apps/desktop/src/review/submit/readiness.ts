import type { FileRow } from "@meatfirewall/shared"

export interface SubmitReadiness {
  /** Non-low-touch files that require a fresh verdict before publishing. */
  required: FileRow[]
  /** Required files that currently have a fresh (non-stale) verdict. */
  decided: FileRow[]
  /** Required files that have no verdict yet. */
  undecided: FileRow[]
  /** Required files whose verdict was given for an older diffHash. */
  stale: FileRow[]
  approvedCount: number
  changesCount: number
  /** True when every non-low-touch file has a fresh verdict (and the PR has files). */
  ready: boolean
  /** First undecided or stale non-low-touch file path, if any. */
  nextPath: string | null
}

/**
 * Returns true when a file's stored verdict does not match the current diff hash
 * (either flagged by the core's `verdictStale` or mismatched with the on-screen `diffHash`).
 */
export function isVerdictStale(file: Pick<FileRow, "verdict" | "verdictStale" | "diffHash">, currentDiffHash?: string): boolean {
  if (!file.verdict) return false
  if (file.verdictStale) return true
  const expectedHash = currentDiffHash ?? file.diffHash
  return Boolean(expectedHash && file.verdict.diffHash !== expectedHash)
}

/** Returns true when a file has a fresh (non-stale) verdict matching its current diff. */
export function isFileDecided(file: Pick<FileRow, "verdict" | "verdictStale" | "diffHash">, currentDiffHash?: string): boolean {
  return Boolean(file.verdict) && !isVerdictStale(file, currentDiffHash)
}

/**
 * Computes whether a PR is ready to submit (§5.4):
 * Submit is enabled once every non-low-touch file has a fresh (non-stale) verdict.
 */
export function computeSubmitReadiness(files: ReadonlyArray<FileRow>): SubmitReadiness {
  const required = files.filter((f) => !f.lowTouch)
  const decided: FileRow[] = []
  const undecided: FileRow[] = []
  const stale: FileRow[] = []
  let approvedCount = 0
  let changesCount = 0

  for (const file of required) {
    if (!file.verdict) {
      undecided.push(file)
    } else if (isVerdictStale(file)) {
      stale.push(file)
    } else {
      decided.push(file)
      if (file.verdict.verdict === "approved") approvedCount++
      else if (file.verdict.verdict === "changes") changesCount++
    }
  }

  const ready = files.length > 0 && decided.length === required.length
  const nextPath = stale[0]?.path ?? undecided[0]?.path ?? null

  return {
    required,
    decided,
    undecided,
    stale,
    approvedCount,
    changesCount,
    ready,
    nextPath,
  }
}

export function formatCharSize(chars: number): string {
  if (chars < 1000) return `${chars} chars`
  return `${(chars / 1000).toFixed(1)} KB`
}
