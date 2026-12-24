/**
 * Unsent text, kept per key outside the DOM. Memory is the source of truth; `storage`
 * (when given) lets drafts survive a remount or restart. Never give settings secrets a storage.
 */
import { useMemo, useState } from "react"

export interface Caret {
  start: number
  end: number
  scrollTop: number
}

export interface DraftStore {
  get(key: string): string | undefined
  set(key: string, value: string): void
  remove(key: string): void
  caret: Map<string, Caret>
}

export function createDraftStore(storage?: Storage | null, prefix = "mf.draft:"): DraftStore {
  const memory = new Map<string, string>()
  // Storage can be missing, full or blocked. None of that may lose text or break typing.
  const attempt = <T>(fn: () => T): T | undefined => {
    try {
      return fn()
    } catch {
      return undefined
    }
  }
  return {
    caret: new Map(),
    get: (key) => memory.get(key) ?? attempt(() => storage?.getItem(prefix + key)) ?? undefined,
    set(key, value) {
      memory.set(key, value)
      if (!storage) return
      try {
        storage.setItem(prefix + key, value)
      } catch {
        // A stale older draft is worse than none.
        attempt(() => storage.removeItem(prefix + key))
      }
    },
    remove(key) {
      memory.delete(key)
      this.caret.delete(key)
      attempt(() => storage?.removeItem(prefix + key))
    },
  }
}

export function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** The draft under `key`. Without a store the draft lives as long as the calling component. */
export function useDraft(key: string, store?: DraftStore) {
  const [own] = useState(() => createDraftStore())
  const target = store ?? own
  return useMemo(
    () => ({
      key,
      store: target,
      read: () => target.get(key),
      write: (value: string) => target.set(key, value),
      clear: () => target.remove(key),
    }),
    [key, target],
  )
}
