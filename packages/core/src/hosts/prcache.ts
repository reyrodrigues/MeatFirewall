/** What the GitHub and GitLab clients share: one request at a time per question, and a cache that belongs to one head commit. */
import { AppError, prFile, type PRDetails, type PRFile } from "@meatfirewall/shared"
import { z } from "zod"
import { diffFromPatch } from "../github/diff.ts"
import type { Clock, Fetched, PRKey, Store } from "../ports.ts"
import { isTransient } from "./transient.ts"

const CACHE_TTL_MS = 60_000

export const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/i)
export const filesEntry = z.object({ head: z.string(), files: z.array(prFile) })
export const diffsEntry = z.object({
  head: z.string(),
  diffs: z.record(z.string(), z.string()),
  fromPatches: z.boolean().optional(),
  missing: z.array(z.string()).optional(),
})
export const commitsEntry = z.object({ head: z.string(), commits: z.array(z.object({ sha: z.string(), message: z.string() })) })

export const keyOf = (pr: PRKey) => pr.url.toLowerCase()

export function parseResponse<T>(schema: z.ZodType<T>, text: string, hostName: string): T {
  try {
    return schema.parse(JSON.parse(text))
  } catch {
    throw new AppError("github", `${hostName} returned a response the app could not read.`, { reason: "bad_response" })
  }
}

/** Wraps a write failure that may still have succeeded on the host with `maybeApplied: true`. */
export async function withMaybeApplied<T>(
  fn: () => Promise<T>,
  classify: (err: unknown) => AppError,
  noun: "pull request" | "merge request",
): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const e = classify(err)
    const unsure =
      e.code === "timeout" ||
      e.code === "aborted" ||
      e.code === "network" ||
      e.code === "internal" ||
      (e.code === "github" && e.details?.reason === "bad_response")
    if (!unsure) throw e
    // Not "internal": the server replaces those messages, and the warning must reach the person.
    throw new AppError(
      e.code === "internal" ? "github" : e.code,
      `${e.message.replace(/\.?$/, ".")} The change may still have been made: check the ${noun} before trying again.`,
      { ...e.details, maybeApplied: true },
    )
  }
}

/** Validates commit SHA and repo-relative file path before sending them to a host API. */
export function assertCommitAndPath(commit: string, filePath: string): string[] {
  if (!sha.safeParse(commit).success) throw new AppError("invalid_input", "Not a full commit id.")
  const parts = filePath.split("/")
  if (filePath.includes("\0") || parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new AppError("invalid_input", "Not a file path inside the repository.")
  }
  return parts
}

/** Rebuilds missing file diffs from per-file API patches and lists files that still have none. */
export function fillDiffsFromPatches(
  split: Record<string, string>,
  files: readonly PRFile[],
): { diffs: Record<string, string>; fromPatches?: boolean; missing?: string[] } {
  const all = new Map(Object.entries(split))
  const missing: string[] = []
  for (const file of files) {
    if (all.has(file.path)) continue
    const built = diffFromPatch(file)
    if (built !== undefined) all.set(file.path, built)
    else if (file.additions + file.deletions > 0 || file.status !== "renamed") missing.push(file.path)
  }
  return { diffs: Object.fromEntries(all), fromPatches: true, missing }
}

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
      try {
        o.cache.putCache(pr.id, kind, entry)
      } catch {
        /* the data is still good */
      }
      return { entry, stale: false }
    } catch (err) {
      const e = o.classify(err)
      if (hit && isTransient(e)) return { entry: hit.entry, stale: true, cause: e }
      throw e
    }
  }

  const fetched = <T>(data: T, stale: boolean, cause?: AppError): Fetched<T> => ({ data, stale, ...(cause ? { cause } : {}) })

  /** Fetches something that belongs to one head commit, and makes sure the PR did not move meanwhile. */
  async function atStableHead<T>(
    pr: PRKey,
    force: boolean,
    fetch: (d: PRDetails) => Promise<T>,
    complete: (value: T, d: PRDetails) => AppError | undefined,
  ): Promise<{ head: string; value: T }> {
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
