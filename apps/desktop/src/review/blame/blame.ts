import type { BlameRange, DiffLine } from "@meatfirewall/shared"

/** "Line 12", "Lines 12–18", and "Removed line 12" where that is all there is. */
export function nameLines(lines: readonly DiffLine[]): string {
  const now = lines.filter((l) => l.side === "new")
  const shown = now.length ? now : lines
  const first = shown[0]!.line
  const last = shown.at(-1)!.line
  const name = first === last ? `line ${first}` : `lines ${first}–${last}`
  return now.length ? name[0]!.toUpperCase() + name.slice(1) : `Removed ${name}`
}

/** The commits that last changed these lines, latest first. */
export function commitsOf(lines: readonly DiffLine[], blame: { old?: readonly BlameRange[]; new?: readonly BlameRange[] }): BlameRange[] {
  const found = new Map<string, BlameRange>()
  for (const l of lines) {
    const range = blame[l.side]?.find((r) => l.line >= r.start && l.line <= r.end)
    if (range) found.set(range.sha, range)
  }
  return [...found.values()].sort((a, b) => b.at - a.at)
}

export function age(at: number, now = Date.now()): string {
  const days = Math.floor((now - at) / 86_400_000)
  if (days < 1) return "today"
  if (days === 1) return "yesterday"
  if (days < 45) return `${days} days ago`
  if (days < 548) return `${Math.round(days / 30.4)} months ago`
  return `${Math.round(days / 365)} years ago`
}
