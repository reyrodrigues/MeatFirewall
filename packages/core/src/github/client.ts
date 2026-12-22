/** GitHub through the person's own `gh` CLI. */
import { z } from "zod"
import {
  AppError, prDetails, prFile, reviewEvent,
  type PRDetails, type PRFile,
} from "@meatfirewall/shared"
import { commitsEntry, createPRCache, keyOf } from "../hosts/prcache.ts"
import type { Clock, Fetched, GitHub, IssueComment, PRCommit, PRKey, Store, ToolRunner } from "../ports.ts"
import { diffFromPatch, splitDiff } from "./diff.ts"
import { classifyGh } from "./errors.ts"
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

const rawCommit = z.object({ sha: z.string(), commit: z.object({ message: z.string() }) })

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
  const { share, forget, shared, cached, fetched, atStableHead, headCheck } = createPRCache({ cache, clock, classify: classifyGh, unreachable: "The connection to GitHub failed.", details, headSha })
  let login: { value: string; at: number } | undefined

  const repoPath = (pr: PRKey) => {
    assertPRKey(pr)
    return `repos/${pr.owner}/${pr.repo}`
  }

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

  function commits(pr: PRKey): Promise<PRCommit[]> {
    return shared(pr, "commits", false, async () => {
      const { entry } = await cached(pr, "commits", commitsEntry, false, await headCheck(pr, false), async () => {
        const { head, value } = await atStableHead(pr, false, () => get(`${repoPath(pr)}/pulls/${pr.number}/commits?per_page=100`, z.array(rawCommit)), () => undefined)
        return { head, commits: value.map((c) => ({ sha: c.sha, message: c.commit.message })) }
      })
      return entry.commits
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
    commits,
    readFileAt,
    comments,
    async createComment(pr, body) {
      const created = await write("POST", `${repoPath(pr)}/issues/${pr.number}/comments`, { body }, rawComment)
      forget(`comments:${keyOf(pr)}`)
      return toComment(created)
    },
    async updateComment(pr, id, body) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new AppError("invalid_input", "Invalid comment id.")
      const updated = await write("PATCH", `${repoPath(pr)}/issues/comments/${id}`, { body }, rawComment)
      forget(`comments:${keyOf(pr)}`)
      return toComment(updated)
    },
    async minimizeComment(_pr, nodeId) {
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
