/** The lines selected in the diff. Kept outside React's tree: only the bar that names them redraws as they change. */
import type { DiffLine } from "@meatfirewall/shared"

export interface LineSelection {
  get(): readonly DiffLine[]
  set(lines: readonly DiffLine[]): void
  subscribe(listener: () => void): () => void
}

const NONE: readonly DiffLine[] = []

export function createLineSelection(): LineSelection {
  let lines = NONE
  const listeners = new Set<() => void>()
  return {
    get: () => lines,
    set(next) {
      if (!next.length && !lines.length) return
      lines = next.length ? next : NONE
      for (const l of listeners) l()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
