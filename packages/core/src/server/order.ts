import type { Brief, PRFile } from "@meatfirewall/shared"

/** Infinity minus itself is not a number. */
const compareRanks = (a: number, b: number) => (a === b ? 0 : a - b)

/**
 * Review order: least severe first, low-touch last, as the plugin's reviewOrder. A file with no
 * brief for its current diff sits in the middle. Ties: smaller change first, then PR order.
 * `files` carry their current diff hash and whether they are low-touch. Where the model ranked the
 * files, `priority` replaces severity: most important first, then those it left out.
 */
export function orderFiles(
  files: (Pick<PRFile, "path" | "additions" | "deletions"> & { diffHash: string; lowTouch: boolean })[],
  briefs: Brief[],
  priority: readonly string[] = [],
): string[] {
  const byPath = new Map(briefs.map((b) => [b.path, b]))
  const place = new Map(priority.map((p, i) => [p, i]))
  const rank = (f: (typeof files)[number]) => {
    if (f.lowTouch) return Infinity
    if (place.size) return place.get(f.path) ?? place.size
    const b = byPath.get(f.path)
    if (!b || b.diffHash !== f.diffHash) return 2.5
    return b.lowTouch ? Infinity : b.severity
  }
  return files
    .map((f, i) => ({ f, i }))
    .sort((a, b) => compareRanks(rank(a.f), rank(b.f)) || a.f.additions + a.f.deletions - (b.f.additions + b.f.deletions) || a.i - b.i)
    .map(({ f }) => f.path)
}
