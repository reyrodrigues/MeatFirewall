import type { BriefStep, Settings } from "@meatfirewall/shared"

export type AutopilotConfig = Settings["autopilot"]

export const DEFAULT_AUTOPILOT_CONFIG: AutopilotConfig = {
  baseSeconds: 30,
  perLineSeconds: 0.15,
  lineThreshold: 60,
  maxSeconds: 300,
  chunkMinSeconds: 20,
  chunkMaxSeconds: 900,
}

export function resolveAutopilotConfig(partial?: Partial<AutopilotConfig>): AutopilotConfig {
  if (!partial) return DEFAULT_AUTOPILOT_CONFIG
  return {
    baseSeconds: partial.baseSeconds ?? DEFAULT_AUTOPILOT_CONFIG.baseSeconds,
    perLineSeconds: partial.perLineSeconds ?? DEFAULT_AUTOPILOT_CONFIG.perLineSeconds,
    lineThreshold: partial.lineThreshold ?? DEFAULT_AUTOPILOT_CONFIG.lineThreshold,
    maxSeconds: partial.maxSeconds ?? DEFAULT_AUTOPILOT_CONFIG.maxSeconds,
    chunkMinSeconds: partial.chunkMinSeconds ?? DEFAULT_AUTOPILOT_CONFIG.chunkMinSeconds,
    chunkMaxSeconds: partial.chunkMaxSeconds ?? DEFAULT_AUTOPILOT_CONFIG.chunkMaxSeconds,
  }
}

/**
 * Computes the autopilot duration (in ms) for a file (§5.2):
 * - Standard file: `baseSeconds + perLineSeconds * max(0, changedLines - lineThreshold)`,
 *   capped at `maxSeconds` (default: 30s + 0.15s * max(0, lines - 60), max 300s / 5 min).
 * - Large file (`chunkCount > 0`): at least `chunkMinSeconds` per chunk (default 20s),
 *   capped at `chunkMaxSeconds` (default 900s / 15 min).
 */
export function computeFileDurationMs(
  changedLines: number,
  config?: Partial<AutopilotConfig>,
  chunkCount?: number,
): number {
  const cfg = resolveAutopilotConfig(config)
  const lines = Math.max(0, changedLines)
  const rawSeconds = cfg.baseSeconds + cfg.perLineSeconds * Math.max(0, lines - cfg.lineThreshold)

  if (chunkCount !== undefined && chunkCount > 0) {
    const minForChunks = chunkCount * cfg.chunkMinSeconds
    const seconds = Math.min(cfg.chunkMaxSeconds, Math.max(rawSeconds, minForChunks))
    return Math.round(seconds * 1000)
  }

  const seconds = Math.min(cfg.maxSeconds, Math.max(cfg.baseSeconds, rawSeconds))
  return Math.round(seconds * 1000)
}

/**
 * Distributes a large file's total autopilot duration across its chunks.
 * Guarantees each chunk gets at least `chunkMinSeconds` (up to `chunkMaxSeconds / chunks.length`
 * when a file has very many chunks), with any remaining budget shared proportionally by changed lines.
 */
export function computeChunkDurationsMs(
  chunks: ReadonlyArray<{ additions: number; deletions: number }>,
  totalFileChangedLines: number,
  config?: Partial<AutopilotConfig>,
): number[] {
  if (chunks.length === 0) return []
  const cfg = resolveAutopilotConfig(config)
  const totalBudgetMs = computeFileDurationMs(totalFileChangedLines, cfg, chunks.length)
  const minPerChunkMs = Math.min(Math.round(cfg.chunkMinSeconds * 1000), Math.floor(totalBudgetMs / chunks.length))
  const remainingMs = Math.max(0, totalBudgetMs - minPerChunkMs * chunks.length)

  const weights = chunks.map((c) => Math.max(1, Math.max(0, c.additions) + Math.max(0, c.deletions)))
  const totalWeight = weights.reduce((sum, w) => sum + w, 0)

  const durations = weights.map((w) => minPerChunkMs + Math.floor((remainingMs * w) / totalWeight))
  const allocated = durations.reduce((sum, d) => sum + d, 0)
  const leftover = totalBudgetMs - allocated
  if (leftover > 0 && durations.length > 0) {
    durations[durations.length - 1] = (durations[durations.length - 1] ?? 0) + leftover
  }
  return durations
}

/** Counts the total diff rows covered by a walkthrough step (inclusive [from, to] ranges). */
export function countStepRows(step: Pick<BriefStep, "rows">): number {
  let total = 0
  for (const [from, to] of step.rows) {
    total += Math.max(1, to - from + 1)
  }
  return Math.max(1, total)
}

export const STEP_MIN_MS = 6_000

/**
 * Shares a file or chunk duration across walkthrough steps (§5.2):
 * each step gets `floor = min(6s, duration / n)`, and the remaining budget is shared
 * proportionally by changed rows (matching the original plugin's `planSteps`).
 * Exact sum of returned durations equals `totalDurationMs`.
 */
export function distributeStepDurationsMs(
  steps: ReadonlyArray<Pick<BriefStep, "rows">>,
  totalDurationMs: number,
  minStepMs: number = STEP_MIN_MS,
): number[] {
  if (steps.length === 0) return []
  const budget = Math.max(0, Math.round(totalDurationMs))
  if (steps.length === 1) return [budget]

  const floorMs = Math.min(Math.max(0, Math.round(minStepMs)), Math.floor(budget / steps.length))
  const remaining = Math.max(0, budget - floorMs * steps.length)

  const weights = steps.map((s) => countStepRows(s))
  const totalWeight = weights.reduce((sum, w) => sum + w, 0)

  const durations = weights.map((w) => floorMs + Math.floor((remaining * w) / totalWeight))
  const allocated = durations.reduce((sum, d) => sum + d, 0)
  let remainder = budget - allocated

  // Distribute rounding remainder to steps with the largest fractional parts.
  const fractionals = weights
    .map((w, i) => ({
      i,
      frac: (remaining * w) / totalWeight - Math.floor((remaining * w) / totalWeight),
    }))
    .sort((a, b) => b.frac - a.frac)

  for (let k = 0; k < fractionals.length && remainder > 0; k++) {
    const idx = fractionals[k]!.i
    durations[idx] = (durations[idx] ?? 0) + 1
    remainder--
  }

  return durations
}

/** Formats remaining milliseconds as MM:SS (rounding up to the nearest second). */
export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.ceil(Math.max(0, remainingMs) / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}
