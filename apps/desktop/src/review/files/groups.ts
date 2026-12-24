import type { PRSummary } from "@meatfirewall/shared"

export interface PrGroups {
  /** Assigned to the person, or waiting for their review. Those that someone asked them for come first. */
  assigned: PRSummary[]
  opened: PRSummary[]
  others: PRSummary[]
}

/** One of their own that is assigned to them as well is in the first group only. */
export function groupPrs(prs: readonly PRSummary[]): PrGroups {
  const groups: PrGroups = { assigned: [], opened: [], others: [] }
  for (const p of prs) (p.waiting || p.role === "assigned" ? groups.assigned : p.role === "author" ? groups.opened : groups.others).push(p)
  const rank = (p: PRSummary) => (p.waiting === "review" ? 0 : 1)
  groups.assigned.sort((a, b) => rank(a) - rank(b))
  return groups
}
