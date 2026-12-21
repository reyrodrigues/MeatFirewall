import type { Brief, PRFile } from "@meatfirewall/shared"

/**
 * Review order: least severe first, low-touch last, as the plugin's reviewOrder. A file with no
 * brief for its current diff sits in the middle. Ties: smaller change first, then PR order.
 * `files` carry their current diff hash and whether the rules mark them low-touch.
 */
export function orderFiles(files: (Pick<PRFile, "path" | "additions" | "deletions"> & { diffHash: string; lowTouch: boolean })[], briefs: Brief[]): string[] {
  const byPath = new Map(briefs.map((b) => [b.path, b]))
  const rank = (f: (typeof files)[number]) => {
    if (f.lowTouch) return 100
    const b = byPath.get(f.path)
    if (!b || b.diffHash !== f.diffHash) return 2.5
    return b.lowTouch ? 100 : b.severity
  }
  return files
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f) - rank(b.f) || a.f.additions + a.f.deletions - (b.f.additions + b.f.deletions) || a.i - b.i)
    .map(({ f }) => f.path)
}
