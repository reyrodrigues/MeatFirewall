import { AppError } from "@meatfirewall/shared"

/** Concurrent callers with the same key share one run. */
export function singleFlight() {
  const running = new Map<string, Promise<unknown>>()
  return {
    has: (key: string) => running.has(key),
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const current = running.get(key)
      if (current) return current as Promise<T>
      const next = (async () => fn())().finally(() => running.delete(key))
      running.set(key, next)
      return next
    },
  }
}

/** Runs calls with the same key one after another, in the order they were made. */
export function keyedQueue() {
  const tails = new Map<string, Promise<unknown>>()
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
    tails.set(key, run)
    void run
      .catch(() => {})
      .finally(() => {
        if (tails.get(key) === run) tails.delete(key)
      })
    return run
  }
}

/** Resolves after `ms`, or rejects with `aborted` if `signal` fires first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError("aborted", "Stopped"))
    const abort = () => {
      clearTimeout(timer)
      reject(new AppError("aborted", "Stopped"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", abort, { once: true })
  })
}

/** Maps `items` with at most `limit` concurrent workers, preserving input order. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Math.max(1, Math.min(limit, items.length))
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i]!, i)
      }
    }),
  )
  return out
}
