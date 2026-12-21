/** GitHub through the person's own `gh` CLI. */
import { z } from "zod"
import {
  AppError, prDetails, prFile, reviewEvent,
  type PRDetails, type PRFile,
} from "@meatfirewall/shared"
import type { Clock, Fetched, GitHub, IssueComment, PRKey, Store, ToolRunner } from "../ports.ts"
import { diffFromPatch, splitDiff } from "./diff.ts"
import { classifyGh, isTransient } from "./errors.ts"
import { assertPRKey } from "./url.ts"

export interface GitHubOptions {
  tools: ToolRunner
  cache: Pick<Store, "getCache" | "putCache">
  clock: Clock
}

export interface DiffsResult extends Fetched<Record<string, string>> {
  /** GitHub refused the whole diff as too large, so these were rebuilt from per-file patches. */
  fromPatches?: boolean
  /** Changed files GitHub gave no diff text for (binary or too large). */
  missing?: string[]
}

export interface MeatGitHub extends GitHub {
  diffs(pr: PRKey, opts?: { force?: boolean }): Promise<DiffsResult>
}

const HOST = "github.com"
const CACHE_TTL_MS = 60_000
const VIEWER_TTL_MS = 5 * 60_000
const READ_TIMEOUT_MS = 30_000
const BIG_TIMEOUT_MS = 90_000
const WRITE_TIMEOUT_MS = 60_000
/** GitHub lists at most this many files of a pull request. */
export const MAX_LISTED_FILES = 3000
const MAX_COMMENT_PAGES = 100

const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/i)
const rawPR = z.object({
  title: z.string().nullish(), body: z.string().nullish(), state: z.string(), merged: z.boolean().nullish(),
  head: z.object({ ref: z.string(), sha }), base: z.object({ ref: z.string(), sha }),
  user: z.object({ login: z.string() }).nullish(),
  additions: z.number(), deletions: z.number(), changed_files: z.number(),
})
const rawFile = z.object({
  filename: z.string().min(1), previous_filename: z.string().nullish(), status: z.string(),
  additions: z.number(), deletions: z.number(), patch: z.string().nullish(), sha: z.string().nullish(),
})
const rawComment = z.object({
  id: z.number(), node_id: z.string(), user: z.object({ login: z.string() }).nullish(), body: z.string().nullish(),
  html_url: z.string().nullish(), created_at: z.string().nullish(), updated_at: z.string().nullish(),
})
const toComment = (c: z.infer<typeof rawComment>): IssueComment => ({
  id: c.id, nodeId: c.node_id, author: c.user?.login ?? "", body: c.body ?? "", url: c.html_url ?? "",
  createdAt: c.created_at ?? "", updatedAt: c.updated_at ?? "",
})

const filesEntry = z.object({ head: z.string(), files: z.array(prFile) })
const diffsEntry = z.object({
  head: z.string(), diffs: z.record(z.string(), z.string()),
  fromPatches: z.boolean().optional(), missing: z.array(z.string()).optional(),
})

function parseResponse<T>(schema: z.ZodType<T>, text: string): T {
  try {
    return schema.parse(JSON.parse(text))
  } catch {
    throw new AppError("github", "GitHub returned a response the app could not read.", { reason: "bad_response" })
  }
}

export function createGitHub({ tools, cache, clock }: GitHubOptions): MeatGitHub {
  const inflight = new Map<string, Promise<unknown>>()
  let login: { value: string; at: number } | undefined

  function share<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const running = inflight.get(key) as Promise<T> | undefined
    if (running) return running
    const promise = fn().finally(() => inflight.delete(key))
    inflight.set(key, promise)
    return promise
  }

  const repoPath = (pr: PRKey) => {
    assertPRKey(pr)
    return `repos/${pr.owner}/${pr.repo}`
  }
  const keyOf = (pr: PRKey) => `${pr.owner}/${pr.repo}#${pr.number}`

  async function gh(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<string> {
    try {
      const { stdout } = await tools.run("gh", ["api", "--hostname", HOST, ...args], { timeoutMs: READ_TIMEOUT_MS, ...opts })
      return stdout
    } catch (err) {
      throw classifyGh(err)
    }
  }
  const get = async <T>(endpoint: string, schema: z.ZodType<T>, timeoutMs?: number): Promise<T> =>
    parseResponse(schema, await gh(["--method", "GET", endpoint], { timeoutMs }))

  /** Exactly one attempt: a write that failed or timed out may still have worked. */
  async function write<T>(method: "POST" | "PATCH" | undefined, endpoint: string, payload: unknown, schema: z.ZodType<T>): Promise<T> {
    try {
      const args = [...(method ? ["--method", method] : []), endpoint, "--input", "-"]
      return parseResponse(schema, await gh(args, { input: JSON.stringify(payload), timeoutMs: WRITE_TIMEOUT_MS }))
    } catch (err) {
      const e = classifyGh(err)
      const unsure = e.code === "timeout" || e.code === "aborted" || e.code === "network" || e.code === "internal"
        || (e.code === "github" && e.details?.reason === "bad_response")
      if (!unsure) throw e
      // Not "internal": the server replaces those messages, and the warning must reach the person.
      throw new AppError(e.code === "internal" ? "github" : e.code, `${e.message.replace(/\.?$/, ".")} The change may still have been made: check the pull request before trying again.`, { ...e.details, maybeApplied: true })
    }
  }

  /** Fresh cache, else GitHub, else (only if GitHub is unreachable) the old cache marked stale. */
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
      const row = cache.getCache<unknown>(pr.id, kind)
      const parsed = row && schema.safeParse(row.data)
      if (row && parsed?.success) hit = { at: row.at, entry: parsed.data }
    } catch {
      /* an unreadable cache is a miss */
    }
    if (!force && hit && clock.now() - hit.at < CACHE_TTL_MS && current(hit.entry)) return { entry: hit.entry, stale: false }
    try {
      const entry = await fetch()
      try { cache.putCache(pr.id, kind, entry) } catch { /* the data is still good */ }
      return { entry, stale: false }
    } catch (err) {
      const e = classifyGh(err)
      if (hit && isTransient(e)) return { entry: hit.entry, stale: true, cause: e }
      throw e
    }
  }

  /** Requests in flight are shared. A forced one also serves ordinary callers, never the reverse. */
  function shared<T>(pr: PRKey, kind: string, force: boolean, fn: () => Promise<T>): Promise<T> {
    assertPRKey(pr)
    const key = `${kind}:${keyOf(pr)}`
    const forced = inflight.get(`${key}:force`) as Promise<T> | undefined
    return forced ?? share(force ? `${key}:force` : key, fn)
  }

  async function fetchDetails(pr: PRKey): Promise<PRDetails> {
    const raw = await get(`${repoPath(pr)}/pulls/${pr.number}`, rawPR)
    return {
      title: raw.title ?? "",
      body: raw.body ?? "",
      // The values `gh pr view` used: OPEN, CLOSED, MERGED.
      state: raw.merged ? "MERGED" : raw.state.toUpperCase(),
      headRef: raw.head.ref,
      baseRef: raw.base.ref,
      headSha: raw.head.sha,
      baseSha: raw.base.sha,
      author: raw.user?.login ?? "",
      additions: raw.additions,
      deletions: raw.deletions,
      changedFiles: raw.changed_files,
    }
  }

  const fetched = <T>(data: T, stale: boolean, cause?: AppError): Fetched<T> => ({ data, stale, ...(cause ? { cause } : {}) })

  function details(pr: PRKey, opts: { force?: boolean } = {}): Promise<Fetched<PRDetails>> {
    const force = opts.force === true
    return shared(pr, "details", force, async () => {
      const { entry, stale, cause } = await cached(pr, "details", prDetails, force, () => true, () => fetchDetails(pr))
      return fetched(entry, stale, cause)
    })
  }

  async function headSha(pr: PRKey): Promise<string> {
    return (await fetchDetails(pr)).headSha
  }

  async function listFiles(pr: PRKey): Promise<PRFile[]> {
    const files: PRFile[] = []
    for (let page = 1; page <= MAX_LISTED_FILES / 100; page++) {
      const batch = await get(`${repoPath(pr)}/pulls/${pr.number}/files?per_page=100&page=${page}`, z.array(rawFile), BIG_TIMEOUT_MS)
      for (const f of batch)
        files.push({
          path: f.filename,
          previousPath: f.previous_filename ?? undefined,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          patch: f.patch ?? undefined,
          sha: f.sha ?? undefined,
        })
      if (batch.length < 100) break
    }
    return files
  }

  /** Fetches something that belongs to one head commit, and makes sure the PR did not move meanwhile. */
  async function atStableHead<T>(pr: PRKey, force: boolean, fetch: (d: PRDetails) => Promise<T>, complete: (value: T, d: PRDetails) => AppError | undefined): Promise<{ head: string; value: T }> {
    let problem = new AppError("conflict", "The pull request changed while it was being read. Refresh to try again.")
    for (let attempt = 0; attempt < 2; attempt++) {
      const d = await details(pr, { force: force || attempt > 0 })
      // Offline: fail here so that the caller falls back to its own cache.
      if (d.stale) throw d.cause ?? new AppError("network", "The connection to GitHub failed.")
      const value = await fetch(d.data)
      if ((await headSha(pr)) !== d.data.headSha) continue
      const incomplete = complete(value, d.data)
      if (!incomplete) return { head: d.data.headSha, value }
      problem = incomplete
    }
    throw problem
  }

  /** A cached entry is only current while the PR still points at the commit it was read from. */
  async function headCheck(pr: PRKey, force: boolean): Promise<(entry: { head: string }) => boolean> {
    try {
      const d = await details(pr, { force })
      return (entry) => d.stale || entry.head === d.data.headSha
    } catch (err) {
      // Unreachable and no cached details: let the fetch fail, so this request's own cache is served.
      if (!isTransient(classifyGh(err))) throw err
      return () => false
    }
  }

  function files(pr: PRKey, opts: { force?: boolean } = {}): Promise<Fetched<PRFile[]>> {
    const force = opts.force === true
    return shared(pr, "files", force, async () => {
      const current = await headCheck(pr, force)
      const { entry, stale, cause } = await cached(pr, "files", filesEntry, force, current, async () => {
        const { head, value } = await atStableHead(pr, false, () => listFiles(pr), (list, d) => {
          if (list.length >= d.changedFiles) return undefined
          return list.length >= MAX_LISTED_FILES
            ? new AppError("github", `This pull request changes ${d.changedFiles} files, but GitHub only lists the first ${MAX_LISTED_FILES}. It cannot be reviewed completely.`, { reason: "files_capped", listed: list.length, total: d.changedFiles })
            : new AppError("github", `GitHub listed only ${list.length} of ${d.changedFiles} changed files. Refresh to try again.`, { reason: "files_incomplete", listed: list.length, total: d.changedFiles })
        })
        return { head, files: value }
      })
      return fetched(entry.files, stale, cause)
    })
  }

  /** Undefined when GitHub (or our size cap) refuses the diff as a whole. */
  async function wholeDiff(pr: PRKey): Promise<string | undefined> {
    try {
      return await gh(["--method", "GET", "-H", "Accept: application/vnd.github.v3.diff", `${repoPath(pr)}/pulls/${pr.number}`], { timeoutMs: BIG_TIMEOUT_MS })
    } catch (err) {
      const e = err as AppError
      if (e.details?.status === 406 || e.details?.reason === "output_too_large") return undefined
      throw e
    }
  }

  function diffs(pr: PRKey, opts: { force?: boolean } = {}): Promise<DiffsResult> {
    const force = opts.force === true
    return shared(pr, "diffs", force, async () => {
      const current = await headCheck(pr, force)
      let listFailure: AppError | undefined
      const { entry, stale, cause } = await cached(pr, "diffs", diffsEntry, force, current, async () => {
        const { head, value } = await atStableHead(pr, false, async (d) => {
          const text = await wholeDiff(pr)
          const split = text === undefined ? {} : splitDiff(text)
          if (text !== undefined && Object.keys(split).length >= d.changedFiles) return { diffs: split }
          const list = await files(pr)
          // A second attempt must not fail for the first one's reason.
          listFailure = undefined
          if (list.stale) listFailure = list.cause ?? new AppError("network", "The connection to GitHub failed.")
          const all = new Map(Object.entries(split))
          const missing: string[] = []
          for (const file of list.data) {
            if (all.has(file.path)) continue
            const built = diffFromPatch(file)
            if (built !== undefined) all.set(file.path, built)
            else if (file.additions + file.deletions > 0 || file.status !== "renamed") missing.push(file.path)
          }
          return { diffs: Object.fromEntries(all), fromPatches: true, missing }
        }, () => listFailure)
        return { head, ...value }
      })
      return {
        ...fetched(entry.diffs, stale, cause),
        ...(entry.fromPatches ? { fromPatches: true } : {}),
        ...(entry.missing?.length ? { missing: entry.missing } : {}),
      }
    })
  }

  async function viewer(opts?: { force?: boolean }): Promise<string | undefined> {
    if (!opts?.force && login && clock.now() - login.at < VIEWER_TTL_MS) return login.value
    return share(opts?.force ? "viewer:now" : "viewer", async () => {
      try {
        const user = await get("user", z.object({ login: z.string().min(1) }))
        login = { value: user.login, at: clock.now() }
        return user.login
      } catch (err) {
        // Offline is not signed out, and saying so would send the person to the wrong fix.
        if ((err as AppError).code !== "gh_unauthenticated") throw err
        login = undefined
        return undefined
      }
    })
  }

  async function readFileAt(pr: PRKey, commit: string, path: string): Promise<string | undefined> {
    const base = repoPath(pr)
    if (!sha.safeParse(commit).success) throw new AppError("invalid_input", "Not a full commit id.")
    const parts = path.split("/")
    if (path.includes("\0") || parts.some((p) => p === "" || p === "." || p === "..")) throw new AppError("invalid_input", "Not a file path inside the repository.")
    const endpoint = `${base}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${commit}`
    return share(`file:${endpoint}`, async () => {
      try {
        const schema = z.union([z.array(z.unknown()), z.object({ type: z.string(), encoding: z.string().optional(), content: z.string().optional() })])
        const found = await get(endpoint, schema)
        // Folders, submodules and links are not files.
        if (Array.isArray(found) || found.type !== "file") return undefined
        if (found.encoding === "base64") return Buffer.from(found.content ?? "", "base64").toString("utf8")
        // Over 1 MB the content is left out and has to be asked for raw.
        return await gh(["--method", "GET", "-H", "Accept: application/vnd.github.raw+json", endpoint], { timeoutMs: BIG_TIMEOUT_MS })
      } catch (err) {
        if ((err as AppError).code === "not_found") return undefined
        throw err
      }
    })
  }

  async function comments(pr: PRKey): Promise<IssueComment[]> {
    const base = `${repoPath(pr)}/issues/${pr.number}/comments`
    return share(`comments:${keyOf(pr)}`, async () => {
      const all: IssueComment[] = []
      for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
        const batch = await get(`${base}?per_page=100&page=${page}`, z.array(rawComment))
        all.push(...batch.map(toComment))
        if (batch.length < 100) return all
      }
      throw new AppError("github", "This pull request has too many comments to read them all.", { reason: "comments_capped" })
    })
  }

  return {
    viewer,
    details,
    files,
    diffs,
    headSha,
    readFileAt,
    comments,
    async createComment(pr, body) {
      const created = await write("POST", `${repoPath(pr)}/issues/${pr.number}/comments`, { body }, rawComment)
      inflight.delete(`comments:${keyOf(pr)}`)
      return toComment(created)
    },
    async updateComment(pr, id, body) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new AppError("invalid_input", "Invalid comment id.")
      const updated = await write("PATCH", `${repoPath(pr)}/issues/comments/${id}`, { body }, rawComment)
      inflight.delete(`comments:${keyOf(pr)}`)
      return toComment(updated)
    },
    async minimizeComment(nodeId) {
      if (!/^[A-Za-z0-9_=-]+$/.test(nodeId)) throw new AppError("invalid_input", "Invalid comment id.")
      const query = "mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: RESOLVED }) { minimizedComment { isMinimized } } }"
      await write(undefined, "graphql", { query, variables: { id: nodeId } }, z.object({ data: z.object({ minimizeComment: z.object({}).loose() }) }))
    },
    async submitReview(pr, review) {
      const base = repoPath(pr)
      const event = reviewEvent.safeParse(review.event)
      if (!event.success) throw new AppError("invalid_input", "Unknown review type.")
      if (!sha.safeParse(review.commitSha).success) throw new AppError("invalid_input", "A review must name the commit that was reviewed.")
      const body = review.body.trim() ? review.body : undefined
      if (!body && event.data !== "APPROVE") throw new AppError("invalid_input", "This kind of review needs a comment.")
      await write("POST", `${base}/pulls/${pr.number}/reviews`, { event: event.data, commit_id: review.commitSha, ...(body ? { body } : {}) }, z.object({}).loose())
    },
  }
}
