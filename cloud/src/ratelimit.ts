export interface RateLimiter {
  /** False when the caller should be turned away. */
  allow(key: string): Promise<boolean>
}

/** Cloudflare's rate limiting binding: approximate, and counted per location. */
export interface RateLimitBinding { limit(options: { key: string }): Promise<{ success: boolean }> }
export const bindingLimiter = (binding: RateLimitBinding): RateLimiter => ({
  allow: async (key) => (await binding.limit({ key })).success,
})

/** Fixed window, in memory. For tests and local development only. */
export function memoryLimiter(limit: number, windowMs = 60_000, now: () => number = Date.now): RateLimiter {
  const seen = new Map<string, { start: number; count: number }>()
  return {
    async allow(key) {
      const t = now()
      let w = seen.get(key)
      if (!w || t - w.start >= windowMs) seen.set(key, (w = { start: t, count: 0 }))
      return ++w.count <= limit
    },
  }
}
