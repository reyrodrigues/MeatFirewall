/**
 * Questions on their way to the core. The field is emptied at once, so until `chat.send` resolves
 * the text lives here; what is left after a quit is given back to the field, never sent again.
 */
import type { ChatMessage } from "@meatfirewall/shared"

export interface PendingSend {
  id: string
  /** What the core was given. */
  text: string
  /** What the field held. */
  typed: string
  at: number
}

const PREFIX = "mf.sending:"
/** Between the clock here and the one that stamps messages. */
const SLACK = 2_000

// Sends this page is still waiting for. A reload or relaunch starts empty.
const inFlight = new Set<string>()

export function createPendingStore(storage: Storage | null) {
  // Used when storage is missing, full or blocked. None of that may break sending.
  const memory = new Map<string, PendingSend[]>()
  const read = (key: string): PendingSend[] => {
    try {
      const raw = storage?.getItem(PREFIX + key)
      const list: unknown = raw ? JSON.parse(raw) : undefined
      if (Array.isArray(list)) return list as PendingSend[]
    } catch {
      /* fall back */
    }
    return memory.get(key) ?? []
  }
  const write = (key: string, list: PendingSend[]) => {
    if (list.length) memory.set(key, list)
    else memory.delete(key)
    try {
      if (list.length) storage?.setItem(PREFIX + key, JSON.stringify(list))
      else storage?.removeItem(PREFIX + key)
    } catch {
      /* memory has it */
    }
  }
  const drop = (key: string, id: string) =>
    write(
      key,
      read(key).filter((p) => p.id !== id),
    )

  return {
    /** Call before the field is emptied. */
    hold(key: string, text: string, typed: string): string {
      const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
      inFlight.add(id)
      write(key, [...read(key), { id, text, typed, at: Date.now() }])
      return id
    },
    /** The core has it, or the field has it back. */
    done(key: string, id: string) {
      inFlight.delete(id)
      drop(key, id)
    },
    /** Failed with no field to return to: keep it for the next one. */
    abandon(id: string) {
      inFlight.delete(id)
    },
    /**
     * Sends nobody is waiting for any more. Those that appear in the thread arrived and are
     * forgotten; the rest are returned, oldest first, and forgotten too.
     */
    takeLost(key: string, history: readonly ChatMessage[]): string[] {
      const orphans = read(key).filter((p) => !inFlight.has(p.id))
      if (!orphans.length) return []
      const seen = new Set<string>()
      const lost: string[] = []
      for (const p of orphans) {
        const arrived = history.find((m) => m.role === "user" && !seen.has(m.id) && m.text === p.text && m.createdAt >= p.at - SLACK)
        if (arrived) seen.add(arrived.id)
        else lost.push(p.typed)
        drop(key, p.id)
      }
      return lost
    },
  }
}

export type PendingStore = ReturnType<typeof createPendingStore>
