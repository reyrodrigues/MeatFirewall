/** What the GitHub and GitLab clients share: one request at a time per question, and a cache that belongs to one head commit. */
import { AppError, type PRDetails } from "@meatfirewall/shared"
import { z } from "zod"
import type { Clock, Fetched, PRKey, Store } from "../ports.ts"
import { isTransient } from "./transient.ts"

const CACHE_TTL_MS = 60_000

export const commitsEntry = z.object({ head: z.string(), commits: z.array(z.object({ sha: z.string(), message: z.string() })) })

export const keyOf = (pr: PRKey) => pr.url.toLowerCase()

export interface PRCacheOptions {
  cache: Pick<Store, "getCache" | "putCache">
  clock: Clock
  /** Turns whatever a request threw into the error the app shows. */
  classify(err: unknown): AppError
  unreachable: string
  details(pr: PRKey, opts?: { force?: boolean }): Promise<Fetched<PRDetails>>
  headSha(pr: PRKey): Promise<string>
}

export function createPRCache(o: PRCacheOptions) {
  const inflight = new Map<string, Promise<unknown>>()

  function share<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const running = inflight.get(key) as Promise<T> | undefined
    if (running) return running
    const promise = fn().finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key)
    })
    inflight.set(key, promise)
    return promise
  }

  /** Requests in flight are shared. A forced one also serves ordinary callers, never the reverse. */
  function shared<T>(pr: PRKey, kind: string, force: boolean, fn: () => Promise<T>): Promise<T> {
    const key = `${kind}:${keyOf(pr)}`
    const forced = inflight.get(`${key}:force`) as Promise<T> | undefined
    return forced ?? share(force ? `${key}:force` : key, fn)
  }

  /** Fresh cache, else the host, else (only if the host is unreachable) the old cache marked stale. */
  async function cached<E>(
    pr: PRKey,
    kind: string,
    schema: z.ZodType<E>,
    force: boolean,
    current: (entry: E) => boolean,
    fetch: () => Promise<E>,
  ): Promise<{ entry: E; stale: boolean; cause?: AppError }> {
    let hit: { at: number; entry: E } | undefined
    try {
      const row = o.cache.getCache<unknown>(pr.id, kind)
      const parsed = row && schema.safeParse(row.data)
      if (row && parsed?.success) hit = { at: row.at, entry: parsed.data }
    } catch {
      /* an unreadable cache is a miss */
    }
    if (!force && hit && o.clock.now() - hit.at < CACHE_TTL_MS && current(hit.entry)) return { entry: hit.entry, stale: false }
    try {
      const entry = await fetch()
      try { o.cache.putCache(pr.id, kind, entry) } catch { /* the data is still good */ }
      return { entry, stale: false }
    } catch (err) {
      const e = o.classify(err)
      if (hit && isTransient(e)) return { entry: hit.entry, stale: true, cause: e }
      throw e
    }
  }

  const fetched = <T>(data: T, stale: boolean, cause?: AppError): Fetched<T> => ({ data, stale, ...(cause ? { cause } : {}) })

  /** Fetches something that belongs to one head commit, and makes sure the PR did not move meanwhile. */
  async function atStableHead<T>(pr: PRKey, force: boolean, fetch: (d: PRDetails) => Promise<T>, complete: (value: T, d: PRDetails) => AppError | undefined): Promise<{ head: string; value: T }> {
    let problem = new AppError("conflict", "The pull request changed while it was being read. Refresh to try again.")
    for (let attempt = 0; attempt < 2; attempt++) {
      const d = await o.details(pr, { force: force || attempt > 0 })
      // Offline: fail here so that the caller falls back to its own cache.
      if (d.stale) throw d.cause ?? new AppError("network", o.unreachable)
      const value = await fetch(d.data)
      if ((await o.headSha(pr)) !== d.data.headSha) continue
      const incomplete = complete(value, d.data)
      if (!incomplete) return { head: d.data.headSha, value }
      problem = incomplete
    }
    throw problem
  }

  /** A cached entry is only current while the PR still points at the commit it was read from. */
  async function headCheck(pr: PRKey, force: boolean): Promise<(entry: { head: string }) => boolean> {
    try {
      const d = await o.details(pr, { force })
      return (entry) => d.stale || entry.head === d.data.headSha
    } catch (err) {
      // Unreachable and no cached details: let the fetch fail, so this request's own cache is served.
      if (!isTransient(o.classify(err))) throw err
      return () => false
    }
  }

  return { share, forget: (key: string) => void inflight.delete(key), shared, cached, fetched, atStableHead, headCheck }
}
