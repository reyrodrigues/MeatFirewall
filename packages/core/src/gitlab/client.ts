/** GitLab (gitlab.com or a company's own) through the person's own `glab` CLI. */
import { createHash } from "node:crypto"
import {
  AppError,
  codeHostOf,
  diffLines,
  hostThread,
  prDetails,
  reviewEvent,
  validGitLabRepo,
  type HostThread,
  type PRDetails,
  type PRFile,
  type ReviewEvent,
} from "@meatfirewall/shared"
import { z } from "zod"
import { splitDiff } from "../github/diff.ts"
import { createBlameCache } from "../hosts/blame.ts"
import type { DiffsResult } from "../github/client.ts"
import {
  assertCommitAndPath,
  commitsEntry,
  createPRCache,
  diffsEntry,
  filesEntry,
  fillDiffsFromPatches,
  keyOf,
  parseResponse,
  sha,
  withMaybeApplied,
} from "../hosts/prcache.ts"
import type { Clock, Fetched, GitHub, IssueComment, PRCommit, PRKey, Store, ToolRunner } from "../ports.ts"
import { readLogins, type GitLabLogin } from "./auth.ts"
import { classifyGlab, signedOut } from "./errors.ts"
import { defuseQuickActions } from "./quickactions.ts"

export interface GitLabOptions {
  tools: ToolRunner
  cache: Pick<Store, "getCache" | "putCache">
  clock: Clock
}

export interface MeatGitLab extends GitHub {
  diffs(pr: PRKey, opts?: { force?: boolean }): Promise<DiffsResult>
  /** Every GitLab glab knows. */
  logins(opts?: { force?: boolean }): Promise<GitLabLogin[]>
}

const LOGINS_TTL_MS = 5 * 60_000
/** A host that was not there may have been signed in to since. */
const UNKNOWN_TTL_MS = 15_000
const READ_TIMEOUT_MS = 30_000
const BIG_TIMEOUT_MS = 90_000
const WRITE_TIMEOUT_MS = 60_000
const MAX_PAGES = 100
/** How every comment by MeatFirewall starts. */
const OURS = "<!-- meatfirewall:"
const REPORTER = 20

const rawMR = z.object({
  title: z.string().nullish(),
  description: z.string().nullish(),
  state: z.string(),
  source_branch: z.string(),
  target_branch: z.string(),
  sha: sha.nullish(),
  diff_refs: z.object({ base_sha: sha.nullish(), start_sha: sha.nullish(), head_sha: sha.nullish() }).nullish(),
  author: z.object({ username: z.string() }).nullish(),
  /** A string, "1000+" at most, and null until GitLab has prepared the merge request. */
  changes_count: z.string().nullish(),
  prepared_at: z.string().nullish(),
})
const stats = z.object({ additions: z.number(), deletions: z.number() })
const rawStats = z.object({
  data: z.object({
    project: z
      .object({
        mergeRequest: z
          .object({
            diffStatsSummary: stats.nullish(),
            diffStats: z.array(stats.extend({ path: z.string() })).nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
})
const rawDiff = z.object({
  old_path: z.string(),
  new_path: z.string().min(1),
  diff: z.string().nullish(),
  new_file: z.boolean(),
  renamed_file: z.boolean(),
  deleted_file: z.boolean(),
})
const rawNote = z.object({
  id: z.number(),
  author: z.object({ id: z.number().nullish(), username: z.string() }).nullish(),
  body: z.string().nullish(),
  system: z.boolean().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  resolvable: z.boolean().nullish(),
  resolved: z.boolean().nullish(),
  position: z
    .object({
      position_type: z.string().nullish(),
      head_sha: z.string().nullish(),
      old_path: z.string().nullish(),
      new_path: z.string().nullish(),
      old_line: z.number().nullish(),
      new_line: z.number().nullish(),
    })
    .nullish(),
})
const rawDiscussion = z.object({ id: z.string().min(1), notes: z.array(rawNote).nullish() })
const rawDraft = z.object({ id: z.number(), note: z.string().nullish() })
const rawBlame = z.object({
  commit: z.object({ id: z.string(), message: z.string(), author_name: z.string(), authored_date: z.string() }),
  lines: z.array(z.string()),
})
const rawCommit = z.object({ id: z.string(), message: z.string().nullish(), title: z.string().nullish() })

const STATS =
  "query($path: ID!, $iid: String!) { project(fullPath: $path) { mergeRequest(iid: $iid) { diffStatsSummary { additions deletions } diffStats { path additions deletions } } } }"
/** GitLab's words for the values GitHub uses. */
const STATES: Record<string, string> = { opened: "OPEN", locked: "OPEN", closed: "CLOSED", merged: "MERGED" }

function countLines(diff: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  let hunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) hunk = true
    else if (hunk && line.startsWith("+")) additions++
    else if (hunk && line.startsWith("-")) deletions++
  }
  return { additions, deletions }
}

export function createGitLab({ tools, cache, clock }: GitLabOptions): MeatGitLab {
  const classifyFor = (host: string) => (err: unknown) => classifyGlab(err, host)
  const { share, forget, shared, cached, fetched, atStableHead, headCheck } = createPRCache({
    cache,
    clock,
    classify: classifyGlab,
    unreachable: "The connection to GitLab failed.",
    details,
    headSha,
  })
  let known: { at: number; logins: GitLabLogin[] } | undefined
  /** The thread each comment starts, which is what GitLab resolves (bounded to prevent unbounded growth). */
  const threadOf = new Map<string, string>()
  const MAX_THREADS = 2000
  /** Shares one GraphQL diffStats read between concurrent `details` and `files` loads. */
  const statsCache = new Map<string, { at: number; value: NonNullable<z.infer<typeof rawStats>["data"]["project"]>["mergeRequest"] }>()
  const STATS_TTL_MS = 10_000

  // ------------------------------------------------------------ requests

  function logins(opts: { force?: boolean } = {}): Promise<GitLabLogin[]> {
    if (!opts.force && known && clock.now() - known.at < LOGINS_TTL_MS) return Promise.resolve(known.logins)
    return share("logins", async () => {
      const found = await readLogins(tools)
      known = { at: clock.now(), logins: found }
      return found
    })
  }

  /** An address someone pasted may name any server: only those the person set up in glab are ever contacted. */
  async function assertKnown(host: string): Promise<void> {
    if (host === "gitlab.com") return
    const has = (list: GitLabLogin[]) => list.some((l) => l.host === host)
    if (has(await logins())) return
    if (known && clock.now() - known.at > UNKNOWN_TTL_MS && has(await logins({ force: true }))) return
    throw signedOut(host)
  }

  function target(pr: PRKey): { host: string; path: string } {
    const h = codeHostOf(pr.url)
    if (h.kind !== "gitlab" || !validGitLabRepo(pr.owner, pr.repo) || !Number.isSafeInteger(pr.number) || pr.number <= 0)
      throw new AppError("invalid_input", "This pull request has an invalid project or number.")
    return { host: h.host, path: `projects/${encodeURIComponent(`${pr.owner}/${pr.repo}`)}` }
  }
  const mrPath = (pr: PRKey) => `${target(pr).path}/merge_requests/${pr.number}`

  async function glab(host: string, args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<string> {
    try {
      await assertKnown(host)
      const { stdout } = await tools.run("glab", ["api", "--hostname", host, ...args], { timeoutMs: READ_TIMEOUT_MS, ...opts })
      return stdout
    } catch (err) {
      throw classifyFor(host)(err)
    }
  }
  const get = async <T>(pr: PRKey, endpoint: string, schema: z.ZodType<T>, timeoutMs?: number): Promise<T> =>
    parseResponse(schema, await glab(target(pr).host, ["--method", "GET", endpoint], { timeoutMs }), "GitLab")

  /** Without this header glab sends a body that GitLab refuses. */
  const JSON_BODY = ["-H", "Content-Type: application/json"]

  /** For requests that GitLab answers with nothing. */
  const send = (pr: PRKey, method: "POST" | "DELETE", endpoint: string, payload?: unknown): Promise<string> =>
    withMaybeApplied(
      () =>
        payload === undefined
          ? glab(target(pr).host, ["--method", method, endpoint], { timeoutMs: WRITE_TIMEOUT_MS })
          : glab(target(pr).host, ["--method", method, ...JSON_BODY, endpoint, "--input", "-"], {
              input: JSON.stringify(payload),
              timeoutMs: WRITE_TIMEOUT_MS,
            }),
      classifyFor(target(pr).host),
      "pull request",
    )

  /** Exactly one attempt: a write that failed or timed out may still have worked. */
  const write = <T>(pr: PRKey, method: "POST" | "PUT", endpoint: string, payload: unknown, schema: z.ZodType<T>): Promise<T> =>
    withMaybeApplied(
      async () => {
        const args = ["--method", method, ...JSON_BODY, endpoint, "--input", "-"]
        return parseResponse(
          schema,
          await glab(target(pr).host, args, { input: JSON.stringify(payload), timeoutMs: WRITE_TIMEOUT_MS }),
          "GitLab",
        )
      },
      classifyGlab,
      "pull request",
    )

  async function pages<T>(pr: PRKey, endpoint: string, item: z.ZodType<T>, what: string, timeoutMs?: number): Promise<T[]> {
    const all: T[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await get(pr, `${endpoint}?per_page=100&page=${page}`, z.array(item), timeoutMs)
      all.push(...batch)
      if (batch.length < 100) return all
    }
    throw new AppError("github", `This pull request has too many ${what} to read them all.`, { reason: "too_many" })
  }

  // ------------------------------------------------------------ reading

  const readMR = (pr: PRKey) => get(pr, mrPath(pr), rawMR)

  function headOf(mr: z.infer<typeof rawMR>): string {
    const head = mr.diff_refs?.head_sha ?? mr.sha
    // Right after it is opened, GitLab answers before it knows what changed.
    if (!head || !mr.diff_refs?.base_sha || (!mr.changes_count && !mr.prepared_at))
      throw new AppError("conflict", "GitLab is still preparing this pull request. Refresh in a moment.")
    return head
  }

  /** GitLab counts changed lines only here. Without them the files' own diffs are counted. */
  async function readStats(pr: PRKey, force = false) {
    const key = keyOf(pr)
    const hit = statsCache.get(key)
    if (!force && hit && clock.now() - hit.at < STATS_TTL_MS) return hit.value ?? undefined
    return share(`stats:${key}`, async () => {
      const { host } = target(pr)
      const input = JSON.stringify({ query: STATS, variables: { path: `${pr.owner}/${pr.repo}`, iid: String(pr.number) } })
      const found = parseResponse(
        rawStats,
        await glab(host, ["--method", "POST", ...JSON_BODY, "graphql", "--input", "-"], { input }),
        "GitLab",
      )
      const value = found.data.project?.mergeRequest ?? undefined
      if (statsCache.size > 100) statsCache.clear()
      statsCache.set(key, { at: clock.now(), value })
      return value
    })
  }

  async function fetchDetails(pr: PRKey, force = false): Promise<PRDetails> {
    const [mr, counted] = await Promise.all([readMR(pr), readStats(pr, force).catch(() => undefined)])
    const count = Number.parseInt(mr.changes_count ?? "0", 10) || 0
    return {
      title: mr.title ?? "",
      body: mr.description ?? "",
      state: STATES[mr.state] ?? mr.state.toUpperCase(),
      headRef: mr.source_branch,
      baseRef: mr.target_branch,
      headSha: headOf(mr),
      baseSha: mr.diff_refs!.base_sha!,
      author: mr.author?.username ?? "",
      additions: counted?.diffStatsSummary?.additions ?? 0,
      deletions: counted?.diffStatsSummary?.deletions ?? 0,
      // "1000+" is one more than GitLab lists, whatever the real number is.
      changedFiles: mr.changes_count?.endsWith("+") ? count + 1 : count,
    }
  }

  async function details(pr: PRKey, opts: { force?: boolean } = {}): Promise<Fetched<PRDetails>> {
    target(pr)
    const force = opts.force === true
    return shared(pr, "details", force, async () => {
      const { entry, stale, cause } = await cached(
        pr,
        "details",
        prDetails,
        force,
        () => true,
        () => fetchDetails(pr, force),
      )
      return fetched(entry, stale, cause)
    })
  }

  async function headSha(pr: PRKey): Promise<string> {
    return headOf(await readMR(pr))
  }

  async function listFiles(pr: PRKey, head: string): Promise<PRFile[]> {
    const [list, counted] = await Promise.all([
      pages(pr, `${mrPath(pr)}/diffs`, rawDiff, "files", BIG_TIMEOUT_MS),
      readStats(pr).catch(() => undefined),
    ])
    const counts = new Map(counted?.diffStats?.map((s) => [s.path, s]))
    return list.map((f) => {
      const patch = f.diff?.replace(/\n$/, "") || undefined
      const { additions, deletions } = counts.get(f.new_path) ?? countLines(patch ?? "")
      return {
        path: f.new_path,
        previousPath: f.renamed_file ? f.old_path : undefined,
        status: f.new_file ? "added" : f.deleted_file ? "removed" : f.renamed_file ? "renamed" : "modified",
        additions,
        deletions,
        patch,
        // GitLab gives no id of the content. The commit stands in, so that a verdict on a file nobody could see never outlives a push.
        sha: patch ? undefined : head,
      }
    })
  }

  function files(pr: PRKey, opts: { force?: boolean } = {}): Promise<Fetched<PRFile[]>> {
    const force = opts.force === true
    return shared(pr, "files", force, async () => {
      const current = await headCheck(pr, force)
      const { entry, stale, cause } = await cached(pr, "files", filesEntry, force, current, async () => {
        const { head, value } = await atStableHead(
          pr,
          false,
          (d) => listFiles(pr, d.headSha),
          (list, d) =>
            list.length >= d.changedFiles
              ? undefined
              : new AppError(
                  "github",
                  `GitLab listed only ${list.length} of the files this pull request changes. It cannot be reviewed completely.`,
                  { reason: "files_incomplete", listed: list.length, total: d.changedFiles },
                ),
        )
        return { head, files: value }
      })
      return fetched(entry.files, stale, cause)
    })
  }

  /** Undefined when GitLab (or our size cap) does not give the diff as a whole. Older versions have no such request. */
  async function wholeDiff(pr: PRKey): Promise<string | undefined> {
    try {
      return await glab(target(pr).host, ["--method", "GET", `${mrPath(pr)}/raw_diffs`], { timeoutMs: BIG_TIMEOUT_MS })
    } catch (err) {
      const e = err as AppError
      if (e.code === "not_found" || e.details?.reason === "output_too_large") return undefined
      throw e
    }
  }

  function diffs(pr: PRKey, opts: { force?: boolean } = {}): Promise<DiffsResult> {
    const force = opts.force === true
    return shared(pr, "diffs", force, async () => {
      const current = await headCheck(pr, force)
      const { entry, stale, cause } = await cached(pr, "diffs", diffsEntry, force, current, async () => {
        let listFailure: AppError | undefined
        const { head, value } = await atStableHead(
          pr,
          false,
          async (d) => {
            const text = await wholeDiff(pr)
            const split = text === undefined ? {} : splitDiff(text)
            if (text !== undefined && Object.keys(split).length >= d.changedFiles) return { diffs: split }
            const list = await files(pr)
            listFailure = list.stale ? (list.cause ?? new AppError("network", "The connection to GitLab failed.")) : undefined
            return fillDiffsFromPatches(split, list.data)
          },
          () => listFailure,
        )
        return { head, ...value }
      })
      return {
        ...fetched(entry.diffs, stale, cause),
        ...(entry.fromPatches ? { fromPatches: true } : {}),
        ...(entry.missing?.length ? { missing: entry.missing } : {}),
      }
    })
  }

  function commits(pr: PRKey): Promise<PRCommit[]> {
    return shared(pr, "commits", false, async () => {
      const { entry } = await cached(pr, "commits", commitsEntry, false, await headCheck(pr, false), async () => {
        const { head, value } = await atStableHead(
          pr,
          false,
          () => get(pr, `${mrPath(pr)}/commits?per_page=100`, z.array(rawCommit)),
          () => undefined,
        )
        // GitLab lists the newest first.
        return { head, commits: value.reverse().map((c) => ({ sha: c.id, message: c.message ?? c.title ?? "" })) }
      })
      return entry.commits
    })
  }

  async function viewer(opts?: { force?: boolean; pr?: PRKey }): Promise<string | undefined> {
    const host = opts?.pr ? target(opts.pr).host : "gitlab.com"
    const saved =
      !opts?.force && known && clock.now() - known.at < LOGINS_TTL_MS ? known.logins.find((l) => l.host === host)?.login : undefined
    if (saved) return saved
    return share(`viewer:${host}${opts?.force ? ":now" : ""}`, async () => {
      try {
        return parseResponse(z.object({ username: z.string().min(1) }), await glab(host, ["--method", "GET", "user"]), "GitLab").username
      } catch (err) {
        // Offline is not signed out, and saying so would send the person to the wrong fix.
        if ((err as AppError).code !== "gh_unauthenticated") throw err
        return undefined
      }
    })
  }

  async function readFileAt(pr: PRKey, commit: string, path: string): Promise<string | undefined> {
    const { host, path: project } = target(pr)
    assertCommitAndPath(commit, path)
    const endpoint = `${project}/repository/files/${encodeURIComponent(path)}/raw?ref=${commit}`
    return share(`file:${host}:${endpoint}`, async () => {
      try {
        return await glab(host, ["--method", "GET", endpoint], { timeoutMs: BIG_TIMEOUT_MS })
      } catch (err) {
        if ((err as AppError).code === "not_found") return undefined
        throw err
      }
    })
  }

  const blameOf = createBlameCache()
  async function blame(pr: PRKey, commit: string, path: string) {
    const { host, path: project } = target(pr)
    assertCommitAndPath(commit, path)
    return blameOf(`${host}/${project}@${commit}:${path}`, async () => {
      try {
        const parts = await get(
          pr,
          `${project}/repository/files/${encodeURIComponent(path)}/blame?ref=${commit}`,
          z.array(rawBlame),
          BIG_TIMEOUT_MS,
        )
        let next = 1
        return parts.map(({ commit: c, lines }) => {
          const start = next
          next += lines.length
          return {
            start,
            end: next - 1,
            sha: c.id,
            url: `https://${host}/${pr.owner}/${pr.repo}/-/commit/${c.id}`,
            title: c.message.split("\n")[0]!,
            author: c.author_name,
            at: Date.parse(c.authored_date),
          }
        })
      } catch (err) {
        if ((err as AppError).code === "not_found") return []
        throw err
      }
    })
  }

  // ------------------------------------------------------------ comments

  const threadKey = (pr: PRKey, note: number) => `${keyOf(pr)}#${note}`

  function rememberThread(pr: PRKey, note: number, thread: string): void {
    const k = threadKey(pr, note)
    threadOf.delete(k)
    threadOf.set(k, thread)
    while (threadOf.size > MAX_THREADS) {
      const oldest = threadOf.keys().next().value
      if (oldest === undefined) break
      threadOf.delete(oldest)
    }
  }

  function toComment(pr: PRKey, thread: string, n: z.infer<typeof rawNote>): IssueComment {
    rememberThread(pr, n.id, thread)
    return {
      id: n.id,
      nodeId: thread,
      author: n.author?.username ?? "",
      body: n.body ?? "",
      url: `${pr.url}#note_${n.id}`,
      createdAt: n.created_at ?? "",
      updatedAt: n.updated_at ?? "",
    }
  }

  /** Whether somebody has a role in the project beyond that of a guest. What cannot be read counts as no. */
  const isMember = (pr: PRKey, user: number) =>
    get(pr, `${target(pr).path}/members/all/${user}`, z.object({ access_level: z.number() })).then(
      (m) => m.access_level >= REPORTER,
      () => false,
    )

  function comments(pr: PRKey): Promise<IssueComment[]> {
    return share(`comments:${keyOf(pr)}`, async () => {
      const threads = await pages(pr, `${mrPath(pr)}/discussions`, rawDiscussion, "comments")
      const prefix = `${keyOf(pr)}#`
      for (const k of threadOf.keys()) if (k.startsWith(prefix)) threadOf.delete(k)
      const found = threads.flatMap((t) => (t.notes ?? []).filter((n) => !n.system).map((n) => ({ thread: t.id, n })))
      // Only for these does it matter who wrote them, and each writer is a request.
      const writers = new Set(found.flatMap(({ n }) => (n.body?.includes(OURS) && n.author?.id ? [n.author.id] : [])))
      const members = new Set<number>()
      await Promise.all([...writers].slice(0, 20).map(async (id) => (await isMember(pr, id)) && members.add(id)))
      return found.map(({ thread, n }) => ({
        ...toComment(pr, thread, n),
        ...(n.author?.id && members.has(n.author.id) ? { association: "MEMBER" } : {}),
      }))
    })
  }

  function threads(pr: PRKey, opts: { force?: boolean } = {}): Promise<Fetched<HostThread[]>> {
    const force = opts.force === true
    return shared(pr, "threads", force, async () => {
      const { entry, stale, cause } = await cached(
        pr,
        "threads",
        z.array(hostThread),
        force,
        () => true,
        async () => {
          const [head, found] = await Promise.all([headSha(pr), pages(pr, `${mrPath(pr)}/discussions`, rawDiscussion, "comments")])
          return found.flatMap((t): HostThread[] => {
            const notes = (t.notes ?? []).filter((n) => !n.system)
            if (!notes.length) return []
            const at = notes[0]!.position
            const line = at?.position_type === "file" ? null : (at?.new_line ?? at?.old_line ?? null)
            const settles = notes.filter((n) => n.resolvable)
            return [
              {
                id: t.id,
                path: at ? (at.new_path ?? at.old_path ?? null) : null,
                side: at && !at.new_line && at.old_line ? "old" : "new",
                line,
                resolved: settles.length > 0 && settles.every((n) => n.resolved),
                outdated: Boolean(at?.head_sha && at.head_sha !== head),
                comments: notes.map((n) => ({
                  author: n.author?.username ?? "ghost",
                  body: n.body ?? "",
                  url: `${pr.url}#note_${n.id}`,
                  at: n.created_at ?? "",
                })),
              },
            ]
          })
        },
      )
      return fetched(entry, stale, cause)
    })
  }

  // ------------------------------------------------------------ a review

  /** Refused with "moved" when the merge request is no longer at the commit that was reviewed. */
  async function approve(pr: PRKey, commit: string): Promise<void> {
    try {
      await write(pr, "POST", `${mrPath(pr)}/approve`, { sha: commit }, z.object({}).loose())
    } catch (err) {
      const e = err as AppError
      if (e.details?.maybeApplied) throw new AppError(e.code, e.message, { ...e.details, approving: true })
      const status = e.details?.status
      if (status === 409)
        throw new AppError(
          "head_moved",
          "The pull request changed since you reviewed it. Nothing was published; look at what changed first.",
          { status },
        )
      if (status !== 401 && status !== 403) throw e
      // GitLab answers the same way to someone who may not approve, who already has, and who is signed out.
      const state = await get(pr, `${mrPath(pr)}/approvals`, z.object({ user_has_approved: z.boolean().nullish() }))
      if (state.user_has_approved) return
      throw new AppError(
        "github",
        "GitLab did not take your approval. You may not be allowed to approve this pull request, or its project asks for your password to do so. Nothing was published.",
        { status: 403 },
      )
    }
  }

  type OnLine = NonNullable<Parameters<GitHub["submitReview"]>[1]["comments"]>[number]

  /** Where each comment goes, in GitLab's terms: an unchanged line is named by its numbers before and after the change. */
  async function positions(pr: PRKey, commit: string, comments: readonly OnLine[]) {
    const [mr, texts, list] = await Promise.all([readMR(pr), diffs(pr), files(pr)])
    const refs = mr.diff_refs
    if (headOf(mr) !== commit)
      throw new AppError("head_moved", "The pull request changed since you reviewed it. Nothing was published; look at what changed first.")
    if (!refs?.base_sha || !refs.start_sha) throw new AppError("conflict", "GitLab did not say what this pull request is compared with.")
    return comments.map((c) => {
      const text = texts.data[c.path] ?? ""
      const rows = text.split("\n")
      const lines = diffLines(text)
      const name = createHash("sha1").update(c.path).digest("hex")
      const at = (line: number) => {
        const l = lines.find((l) => l.side === c.side && l.line === line)
        if (!l) throw new AppError("conflict", `Line ${line} of ${c.path} is no longer in the diff. Nothing was published.`)
        const [before, after] = l.side === "old" ? [l.line, l.other] : [l.other, l.line]
        const kind = rows[l.row]!.startsWith("+") ? "new" : l.side === "old" ? "old" : null
        return {
          code: `${name}_${before}_${after}`,
          kind,
          numbers: { ...(kind === "new" ? {} : { old_line: before }), ...(kind === "old" ? {} : { new_line: after }) },
        }
      }
      const end = at(c.line)
      const ends = [at(c.startLine ?? c.line), end].map((e) => ({ line_code: e.code, ...(e.kind ? { type: e.kind } : {}), ...e.numbers }))
      return {
        position_type: "text",
        base_sha: refs.base_sha,
        start_sha: refs.start_sha,
        head_sha: commit,
        old_path: list.data.find((f) => f.path === c.path)?.previousPath ?? c.path,
        new_path: c.path,
        ...end.numbers,
        ...(c.startLine ? { line_range: { start: ends[0], end: ends[1] } } : {}),
      }
    })
  }

  /**
   * A review with comments on lines. They wait on GitLab as drafts that only the person sees, and one request
   * then publishes them all, so that half a review can never be there.
   */
  async function submitDrafts(
    pr: PRKey,
    review: { event: ReviewEvent; body?: string; commitSha: string; comments: readonly OnLine[] },
  ): Promise<{ notice?: string }> {
    const at = `${mrPath(pr)}/draft_notes`
    const ours = [
      ...review.comments.map((c) => defuseQuickActions(c.body)),
      // The text of the review goes last, as a comment on no line.
      ...(review.body ? [review.body] : []),
    ]
    const pending = () => pages(pr, at, rawDraft, "drafts")
    const isOurs = (d: z.infer<typeof rawDraft>) => ours.some((body) => body.trim() === d.note?.trim())
    const clear = async (drafts: z.infer<typeof rawDraft>[]) => {
      for (const d of drafts) await send(pr, "DELETE", `${at}/${d.id}`)
    }
    const places = await positions(pr, review.commitSha, review.comments)
    // Publishing takes every draft, so any of theirs would go out too. One of ours is left from an attempt that failed.
    const before = await pending()
    if (before.some((d) => !isOurs(d)))
      throw new AppError(
        "conflict",
        "You have a review of this pull request on GitLab that you have not finished. Submit or discard it there first. Nothing was published.",
        { notSent: true },
      )
    try {
      await clear(before)
      for (const [i, note] of ours.entries()) await write(pr, "POST", at, { note, ...(places[i] ? { position: places[i] } : {}) }, rawDraft)
      if (review.event === "APPROVE") await approve(pr, review.commitSha)
    } catch (err) {
      await pending()
        .then((all) => clear(all.filter(isOurs)))
        .catch(() => {})
      const e = err as AppError
      // An approval may be there after all. A draft is seen by nobody else.
      if (e.details?.approving) throw e
      const { maybeApplied: _, ...details } = e.details ?? {}
      const why = e.message.split(" The change may still have been made")[0]!
      throw new AppError(e.code, why.includes("Nothing was published") ? why : `${why} Nothing was published.`, {
        ...details,
        notSent: true,
      })
    }
    const asks = review.event === "REQUEST_CHANGES"
    try {
      await send(pr, "POST", `${at}/bulk_publish`, asks ? { reviewer_state: "requested_changes" } : {})
    } catch (err) {
      const e = err as AppError
      const approved = review.event === "APPROVE" ? "Your approval is on GitLab. " : ""
      throw new AppError(
        e.code,
        `${approved}The comments may still be a draft there that only you see: ${e.message.split(" The change may still have been made")[0]!}`,
        { ...e.details, maybeApplied: true },
      )
    }
    return asks ? askedForChanges(pr) : {}
  }

  /** GitLab has no request for this, only a command inside a comment, which it may ignore. */
  async function requestChanges(pr: PRKey, body: string): Promise<{ notice?: string }> {
    await write(pr, "POST", `${mrPath(pr)}/notes`, { body: `${body}\n\n/submit_review requested_changes` }, z.object({}).loose())
    return askedForChanges(pr)
  }

  /** Whether GitLab counts it as a change request. */
  async function askedForChanges(pr: PRKey): Promise<{ notice?: string }> {
    const reviewer = z.object({ user: z.object({ username: z.string() }).nullish(), state: z.string().nullish() })
    try {
      const [me, list] = await Promise.all([viewer({ pr }), get(pr, `${mrPath(pr)}/reviewers`, z.array(reviewer))])
      if (list.some((r) => r.state === "requested_changes" && r.user?.username.toLowerCase() === me?.toLowerCase())) return {}
      return {
        notice:
          "Your comment is on GitLab, but GitLab did not record it as a change request. You may not be allowed to approve this pull request, which it also asks for here.",
      }
    } catch {
      return { notice: "Your comment is on GitLab. Whether it counts as a change request could not be checked." }
    }
  }

  return {
    logins,
    viewer,
    details,
    files,
    diffs,
    headSha,
    commits,
    readFileAt,
    blame,
    // GitLab already gives the commit its own diff starts from.
    mergeBase: async (_pr, base) => base,
    comments,
    threads,
    /** As a thread, since only those can be resolved. */
    async createComment(pr, body) {
      const created = await write(pr, "POST", `${mrPath(pr)}/discussions`, { body: defuseQuickActions(body) }, rawDiscussion)
      forget(`comments:${keyOf(pr)}`)
      const note = created.notes?.[0]
      if (!note)
        throw new AppError("github", "GitLab did not say where the comment is. Check the pull request before trying again.", {
          maybeApplied: true,
        })
      return toComment(pr, created.id, note)
    },
    async updateComment(pr, id, body) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new AppError("invalid_input", "Invalid comment id.")
      if (!threadOf.has(threadKey(pr, id))) await comments(pr)
      const thread = threadOf.get(threadKey(pr, id))
      if (!thread) throw new AppError("not_found", "That comment is no longer on the pull request.")
      const updated = await write(pr, "PUT", `${mrPath(pr)}/notes/${id}`, { body: defuseQuickActions(body) }, rawNote)
      forget(`comments:${keyOf(pr)}`)
      return toComment(pr, thread, updated)
    },
    async minimizeComment(pr, thread) {
      if (!/^[A-Za-z0-9]+$/.test(thread)) throw new AppError("invalid_input", "Invalid comment id.")
      await write(pr, "PUT", `${mrPath(pr)}/discussions/${thread}`, { resolved: true }, z.object({}).loose())
    },
    async submitReview(pr, review) {
      target(pr)
      const event = reviewEvent.safeParse(review.event)
      if (!event.success) throw new AppError("invalid_input", "Unknown review type.")
      if (!sha.safeParse(review.commitSha).success) throw new AppError("invalid_input", "A review must name the commit that was reviewed.")
      const body = review.body.trim() ? defuseQuickActions(review.body) : undefined
      const onLines = review.comments ?? []
      if (!body && event.data !== "APPROVE" && !(onLines.length && event.data === "COMMENT"))
        throw new AppError("invalid_input", "This kind of review needs a comment.")
      if (onLines.length) return submitDrafts(pr, { event: event.data, body, commitSha: review.commitSha, comments: onLines })
      if (event.data === "REQUEST_CHANGES") return requestChanges(pr, body!)
      // First, because it is what GitLab may refuse: then nothing at all has been published.
      if (event.data === "APPROVE") await approve(pr, review.commitSha)
      if (!body) return
      try {
        await write(pr, "POST", `${mrPath(pr)}/notes`, { body }, z.object({}).loose())
      } catch (err) {
        if (event.data !== "APPROVE") throw err
        throw new AppError("github", "Your approval is on GitLab, but the comment that goes with it may not be", { maybeApplied: true })
      }
    },
  }
}
