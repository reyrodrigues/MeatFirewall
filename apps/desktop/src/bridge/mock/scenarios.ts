/** Scenarios are chosen with `?mock=<name>`; see docs/reports/0B-ui.md. */
export const SCENARIOS = [
  "default",
  "first-run",
  "checking",
  "new",
  "empty",
  "no-model",
  "offline",
  "error",
  "self",
  "third-party",
  "no-context",
  "running",
  "large",
] as const
export type Scenario = (typeof SCENARIOS)[number]

export interface MockOptions {
  /** window.location.search; reads `mock`, `latency`, `gh` and `briefMs`. */
  search?: string
  scenario?: Scenario
  /** Delay before each answer and between stream pieces. */
  latencyMs?: number
  /** Time the background job spends on each brief. */
  briefMs?: number
  /** For the `error` and `new` scenarios: gh not installed instead of signed out. */
  ghMissing?: boolean
}

export function readOptions(options: MockOptions): Required<Omit<MockOptions, "search">> {
  const q = new URLSearchParams(options.search ?? "")
  const name = options.scenario ?? q.get("mock")
  const scenario = SCENARIOS.find((s) => s === name) ?? "default"
  const num = (key: string, fallback: number) => (q.has(key) && Number.isFinite(Number(q.get(key))) ? Number(q.get(key)) : fallback)
  const latencyMs = options.latencyMs ?? num("latency", 60)
  return {
    scenario,
    latencyMs,
    briefMs: options.briefMs ?? num("briefMs", latencyMs === 0 ? 0 : 1500),
    ghMissing: options.ghMissing ?? q.get("gh") === "missing",
  }
}
