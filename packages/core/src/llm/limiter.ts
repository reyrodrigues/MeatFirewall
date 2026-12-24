import { AppError } from "@meatfirewall/shared"

/** A fair (first come, first served) limit on calls at once, lowered when a host pushes back. */
const RECOVER_AFTER = 5

interface Lane {
  active: number
  queue: (() => void)[]
  penalty: number
  successes: number
}

export function createLimiter(base: (id: string) => number) {
  const lanes = new Map<string, Lane>()
  const lane = (id: string): Lane => {
    let l = lanes.get(id)
    if (!l) lanes.set(id, (l = { active: 0, queue: [], penalty: 0, successes: 0 }))
    return l
  }
  const max = (id: string) => Math.max(1, base(id) - lane(id).penalty)
  const admit = (id: string) => {
    const l = lane(id)
    while (l.queue.length && l.active < max(id)) {
      l.active++
      l.queue.shift()!()
    }
  }

  return {
    async run<T>(id: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const l = lane(id)
      const aborted = () => new AppError("aborted", "Stopped")
      if (signal?.aborted) throw aborted()
      await new Promise<void>((resolve, reject) => {
        const enter = () => {
          signal?.removeEventListener("abort", leave)
          resolve()
        }
        const leave = () => {
          l.queue.splice(l.queue.indexOf(enter), 1)
          reject(aborted())
        }
        signal?.addEventListener("abort", leave, { once: true })
        l.queue.push(enter)
        admit(id)
      })
      try {
        return await fn()
      } finally {
        l.active--
        admit(id)
      }
    },
    /** The host answered 429 or 5xx. */
    penalize(id: string) {
      const l = lane(id)
      l.penalty = Math.min(l.penalty + 1, Math.max(0, base(id) - 1))
      l.successes = 0
    },
    succeeded(id: string) {
      const l = lane(id)
      if (!l.penalty || ++l.successes < RECOVER_AFTER) return
      l.penalty--
      l.successes = 0
      admit(id)
    },
    /** The limit in force now. */
    current: max,
  }
}
