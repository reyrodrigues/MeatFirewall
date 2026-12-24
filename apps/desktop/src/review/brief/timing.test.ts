import { describe, expect, it } from "vitest"
import { computeChunkDurationsMs, computeFileDurationMs, countStepRows, distributeStepDurationsMs, formatCountdown } from "./timing.ts"

describe("autopilot timing math (§5.2)", () => {
  it("gives small files (<= 60 changed lines) exactly 30s", () => {
    expect(computeFileDurationMs(0)).toBe(30_000)
    expect(computeFileDurationMs(25)).toBe(30_000)
    expect(computeFileDurationMs(60)).toBe(30_000)
  })

  it("applies 30s + 0.15s * (lines - 60) for medium files", () => {
    // 160 lines => 30 + 0.15 * 100 = 45s
    expect(computeFileDurationMs(160)).toBe(45_000)
    // 260 lines => 30 + 0.15 * 200 = 60s
    expect(computeFileDurationMs(260)).toBe(60_000)
    // 106 lines => 30 + 0.15 * 46 = 36.9s
    expect(computeFileDurationMs(106)).toBe(36_900)
  })

  it("caps standard files at 5 minutes (300s)", () => {
    // 1860 lines => 30 + 0.15 * 1800 = 300s
    expect(computeFileDurationMs(1860)).toBe(300_000)
    expect(computeFileDurationMs(5000)).toBe(300_000)
  })

  it("gives large files at least 20s per chunk, up to 15 minutes (900s)", () => {
    // 1050 lines => raw = 30 + 0.15 * 990 = 178.5s; 10 chunks * 20s = 200s => 200s
    expect(computeFileDurationMs(1050, undefined, 10)).toBe(200_000)
    // 3000 lines => raw = 30 + 0.15 * 2940 = 471s; 8 chunks * 20s = 160s => 471s
    expect(computeFileDurationMs(3000, undefined, 8)).toBe(471_000)
    // 60 chunks * 20s = 1200s => capped at 900s (15 min)
    expect(computeFileDurationMs(2000, undefined, 60)).toBe(900_000)
    // 10000 lines => raw = 1521s => capped at 900s (15 min)
    expect(computeFileDurationMs(10_000, undefined, 8)).toBe(900_000)
  })

  it("respects custom Settings.autopilot overrides", () => {
    expect(computeFileDurationMs(100, { baseSeconds: 15, perLineSeconds: 0.5, lineThreshold: 20, maxSeconds: 120 })).toBe(55_000)
    expect(computeFileDurationMs(500, { baseSeconds: 15, perLineSeconds: 0.5, lineThreshold: 20, maxSeconds: 120 })).toBe(120_000)
  })

  it("distributes large file budget across chunks with >= 20s floor and exact sum", () => {
    const chunks = [
      { additions: 100, deletions: 20 }, // 120
      { additions: 300, deletions: 60 }, // 360
      { additions: 600, deletions: 120 }, // 720
    ]
    const total = 1200
    const durations = computeChunkDurationsMs(chunks, total)
    expect(durations).toHaveLength(3)
    for (const d of durations) expect(d).toBeGreaterThanOrEqual(20_000)
    // Larger chunks get strictly more time
    expect(durations[2]!).toBeGreaterThan(durations[1]!)
    expect(durations[1]!).toBeGreaterThan(durations[0]!)
    // Exact sum matches computeFileDurationMs(1200, undefined, 3)
    const sum = durations.reduce((a, b) => a + b, 0)
    expect(sum).toBe(computeFileDurationMs(total, undefined, 3))
  })

  it("counts step rows across multiple inclusive ranges", () => {
    expect(countStepRows({ rows: [[0, 0]] })).toBe(1)
    expect(countStepRows({ rows: [[0, 9]] })).toBe(10)
    expect(
      countStepRows({
        rows: [
          [0, 4],
          [10, 14],
        ],
      }),
    ).toBe(10)
  })

  it("gives each step a 6s floor (or duration/n) and shares remaining time proportionally by rows", () => {
    // 1-row step vs 499-row step in a 90s file: small step must get >= 6s floor, never ~180ms
    const skewed = [
      { rows: [[0, 0]] as [number, number][] }, // 1 row
      { rows: [[1, 499]] as [number, number][] }, // 499 rows
    ]
    const skewedDurations = distributeStepDurationsMs(skewed, 90_000)
    expect(skewedDurations[0]!).toBeGreaterThanOrEqual(6_000)
    expect(skewedDurations[1]!).toBeGreaterThan(skewedDurations[0]!)
    expect(skewedDurations[0]! + skewedDurations[1]!).toBe(90_000)

    // 3 steps in 40s: floor = 6s * 3 = 18s; remaining = 22s shared 25% / 50% / 25% => 11.5s / 17s / 11.5s
    const steps = [
      { rows: [[0, 9]] as [number, number][] }, // 10 rows (25%)
      { rows: [[10, 29]] as [number, number][] }, // 20 rows (50%)
      { rows: [[30, 39]] as [number, number][] }, // 10 rows (25%)
    ]
    const durations = distributeStepDurationsMs(steps, 40_000)
    expect(durations).toEqual([11_500, 17_000, 11_500])

    // When duration / n < 6s (e.g. 6 steps in 30s -> floor = 5s each)
    const manySteps = Array.from({ length: 6 }, (_, i) => ({ rows: [[i, i]] as [number, number][] }))
    expect(distributeStepDurationsMs(manySteps, 30_000)).toEqual([5_000, 5_000, 5_000, 5_000, 5_000, 5_000])

    // Non-divisible total preserves exact sum
    const oddDurations = distributeStepDurationsMs(steps, 30_001)
    expect(oddDurations.reduce((a, b) => a + b, 0)).toBe(30_001)
  })

  it("formats countdowns as MM:SS", () => {
    expect(formatCountdown(0)).toBe("0:00")
    expect(formatCountdown(-500)).toBe("0:00")
    expect(formatCountdown(18_000)).toBe("0:18")
    expect(formatCountdown(18_001)).toBe("0:19")
    expect(formatCountdown(125_000)).toBe("2:05")
  })
})
