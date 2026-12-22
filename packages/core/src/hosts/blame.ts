/** Who last changed each line of a file. A commit never changes, so an answer is kept until newer ones push it out. */
import type { BlameRange } from "@meatfirewall/shared"

const KEPT = 40

export function createBlameCache() {
  const kept = new Map<string, Promise<BlameRange[]>>()
  return (key: string, load: () => Promise<BlameRange[]>): Promise<BlameRange[]> => {
    const value = kept.get(key) ?? load()
    // Last in the map is last to go.
    kept.delete(key)
    kept.set(key, value)
    value.catch(() => kept.get(key) === value && kept.delete(key))
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!)
    return value
  }
}
