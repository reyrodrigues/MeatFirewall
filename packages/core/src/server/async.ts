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
