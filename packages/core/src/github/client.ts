/** GitHub through the person's own `gh` CLI. */
import { z } from "zod"
import { AppError, hostThread, prDetails, reviewEvent, type HostThread, type PRDetails, type PRFile } from "@meatfirewall/shared"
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
import { createBlameCache } from "../hosts/blame.ts"
import type { Clock, Fetched, GitHub, IssueComment, PRCommit, PRKey, Store, ToolRunner } from "../ports.ts"
import { splitDiff } from "./diff.ts"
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

const rawPR = z.object({
  title: z.string().nullish(),
  body: z.string().nullish(),
  state: z.string(),
  merged: z.boolean().nullish(),
  head: z.object({ ref: z.string(), sha }),
  base: z.object({ ref: z.string(), sha }),
  user: z.object({ login: z.string() }).nullish(),
  additions: z.number(),
  deletions: z.number(),
  changed_files: z.number(),
})
const rawFile = z.object({
  filename: z.string().min(1),
  previous_filename: z.string().nullish(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  patch: z.string().nullish(),
  sha: z.string().nullish(),
})
const rawBlame = z.object({
  data: z.object({
    repository: z.object({
      object: z
        .object({
          blame: z.object({
            ranges: z.array(
              z.object({
                startingLine: z.number(),
                endingLine: z.number(),
                commit: z.object({
                  oid: z.string(),
                  url: z.string(),
                  messageHeadline: z.string(),
                  authoredDate: z.string(),
                  author: z.object({ name: z.string().nullish(), user: z.object({ login: z.string() }).nullish() }).nullish(),
                }),
              }),
            ),
          }),
        })
        .nullable(),
    }),
  }),
})
const BLAME =
  "query($owner: String!, $name: String!, $commit: GitObjectID!, $path: String!) { repository(owner: $owner, name: $name) { object(oid: $commit) { ... on Commit { blame(path: $path) { ranges { startingLine endingLine commit { oid url messageHeadline authoredDate author { name user { login } } } } } } } } }"
const rawComment = z.object({
  id: z.number(),
  node_id: z.string(),
  user: z.object({ login: z.string() }).nullish(),
  body: z.string().nullish(),
  html_url: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  author_association: z.string().nullish(),
})
const toComment = (c: z.infer<typeof rawComment>): IssueComment => ({
  id: c.id,
  nodeId: c.node_id,
  author: c.user?.login ?? "",
  body: c.body ?? "",
  url: c.html_url ?? "",
  createdAt: c.created_at ?? "",
  updatedAt: c.updated_at ?? "",
  ...(c.author_association ? { association: c.author_association } : {}),
})

const cursor = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() })
const said = { author: z.object({ login: z.string() }).nullish(), body: z.string(), url: z.string(), state: z.string() }
const inPR = <T extends z.ZodRawShape>(shape: T) => z.object({ data: z.object({ repository: z.object({ pullRequest: z.object(shape) }) }) })
const rawThreads = inPR({
  reviewThreads: z.object({
    pageInfo: cursor,
    nodes: z.array(
      z.object({
        id: z.string(),
        isResolved: z.boolean(),
        isOutdated: z.boolean(),
        path: z.string(),
        line: z.number().nullish(),
        originalLine: z.number().nullish(),
        startLine: z.number().nullish(),
        originalStartLine: z.number().nullish(),
        diffSide: z.string().nullish(),
        subjectType: z.string().nullish(),
        comments: z.object({ nodes: z.array(z.object({ ...said, createdAt: z.string() })) }),
      }),
    ),
  }),
})
const rawReviews = inPR({
  reviews: z.object({ pageInfo: cursor, nodes: z.array(z.object({ ...said, id: z.string(), submittedAt: z.string().nullish() })) }),
})
const paged = (what: string) =>
  `query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${what} } } }`
const THREADS = paged(
  "reviewThreads(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated path line originalLine startLine originalStartLine diffSide subjectType comments(first: 100) { nodes { author { login } body url state createdAt } } } }",
)
const REVIEWS = paged(
  "reviews(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id author { login } body url state submittedAt } }",
)

const rawCommit = z.object({ sha: z.string(), commit: z.object({ message: z.string() }) })

export function createGitHub({ tools, cache, clock }: GitHubOptions): MeatGitHub {
  const { share, forget, shared, cached, fetched, atStableHead, headCheck } = createPRCache({
    cache,
    clock,
    classify: classifyGh,
    unreachable: "The connection to GitHub failed.",
    details,
    headSha,
  })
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
    parseResponse(schema, await gh(["--method", "GET", endpoint], { timeoutMs }), "GitHub")

  /** Exactly one attempt: a write that failed or timed out may still have worked. */
  const write = <T>(method: "POST" | "PATCH" | undefined, endpoint: string, payload: unknown, schema: z.ZodType<T>): Promise<T> =>
    withMaybeApplied(
      async () => {
        const args = [...(method ? ["--method", method] : []), endpoint, "--input", "-"]
        return parseResponse(schema, await gh(args, { input: JSON.stringify(payload), timeoutMs: WRITE_TIMEOUT_MS }), "GitHub")
      },
      classifyGh,
      "pull request",
    )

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
      const { entry, stale, cause } = await cached(
        pr,
        "details",
        prDetails,
        force,
        () => true,
        () => fetchDetails(pr),
      )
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
        const { head, value } = await atStableHead(
          pr,
          false,
          () => listFiles(pr),
          (list, d) => {
            if (list.length >= d.changedFiles) return undefined
            return list.length >= MAX_LISTED_FILES
              ? new AppError(
                  "github",
                  `This pull request changes ${d.changedFiles} files, but GitHub only lists the first ${MAX_LISTED_FILES}. It cannot be reviewed completely.`,
                  { reason: "files_capped", listed: list.length, total: d.changedFiles },
                )
              : new AppError("github", `GitHub listed only ${list.length} of ${d.changedFiles} changed files. Refresh to try again.`, {
                  reason: "files_incomplete",
                  listed: list.length,
                  total: d.changedFiles,
                })
          },
        )
        return { head, files: value }
      })
      return fetched(entry.files, stale, cause)
    })
  }

  /** Undefined when GitHub (or our size cap) refuses the diff as a whole. */
  async function wholeDiff(pr: PRKey): Promise<string | undefined> {
    try {
      return await gh(["--method", "GET", "-H", "Accept: application/vnd.github.v3.diff", `${repoPath(pr)}/pulls/${pr.number}`], {
        timeoutMs: BIG_TIMEOUT_MS,
      })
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
        const { head, value } = await atStableHead(
          pr,
          false,
          async (d) => {
            const text = await wholeDiff(pr)
            const split = text === undefined ? {} : splitDiff(text)
            if (text !== undefined && Object.keys(split).length >= d.changedFiles) return { diffs: split }
            const list = await files(pr)
            // A second attempt must not fail for the first one's reason.
            listFailure = undefined
            if (list.stale) listFailure = list.cause ?? new AppError("network", "The connection to GitHub failed.")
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
        const { head, value } = await atStableHead(
          pr,
          false,
          () => get(`${repoPath(pr)}/pulls/${pr.number}/commits?per_page=100`, z.array(rawCommit)),
          () => undefined,
        )
        return { head, commits: value.map((c) => ({ sha: c.sha, message: c.commit.message })) }
      })
      return entry.commits
    })
  }

  async function readFileAt(pr: PRKey, commit: string, path: string): Promise<string | undefined> {
    const base = repoPath(pr)
    const parts = assertCommitAndPath(commit, path)
    const endpoint = `${base}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${commit}`
    return share(`file:${endpoint}`, async () => {
      try {
        const schema = z.union([
          z.array(z.unknown()),
          z.object({ type: z.string(), encoding: z.string().optional(), content: z.string().optional() }),
        ])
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

  const blameOf = createBlameCache()
  async function blame(pr: PRKey, commit: string, path: string) {
    repoPath(pr)
    assertCommitAndPath(commit, path)
    return blameOf(`${pr.owner}/${pr.repo}@${commit}:${path}`, async () => {
      const input = JSON.stringify({ query: BLAME, variables: { owner: pr.owner, name: pr.repo, commit, path } })
      const found = parseResponse(rawBlame, await gh(["graphql", "--input", "-"], { input }), "GitHub")
      return (found.data.repository.object?.blame.ranges ?? []).map(({ startingLine, endingLine, commit: c }) => ({
        start: startingLine,
        end: endingLine,
        sha: c.oid,
        url: c.url,
        title: c.messageHeadline,
        author: c.author?.user?.login ?? c.author?.name ?? "Unknown",
        at: Date.parse(c.authoredDate),
      }))
    })
  }

  const bases = new Map<string, string>()
  async function mergeBase(pr: PRKey, base: string, head: string): Promise<string> {
    if (![base, head].every((s) => sha.safeParse(s).success)) throw new AppError("invalid_input", "Not a full commit id.")
    const key = `${repoPath(pr)}/compare/${base}...${head}`
    // The first page would bring every changed file along.
    const found =
      bases.get(key) ?? (await get(`${key}?per_page=1&page=2`, z.object({ merge_base_commit: z.object({ sha }) }))).merge_base_commit.sha
    bases.set(key, found)
    return found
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

  /** Posted here since the last read: the cache is not enough then. */
  const posted = new Set<string>()

  async function connection<T, N>(
    pr: PRKey,
    query: string,
    schema: z.ZodType<T>,
    pick: (page: T) => { pageInfo: z.infer<typeof cursor>; nodes: N[] },
  ): Promise<N[]> {
    assertPRKey(pr)
    const all: N[] = []
    let after: string | null = null
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const input = JSON.stringify({ query, variables: { owner: pr.owner, name: pr.repo, number: pr.number, after } })
      const { nodes, pageInfo } = pick(parseResponse(schema, await gh(["graphql", "--input", "-"], { input }), "GitHub"))
      all.push(...nodes)
      if (!pageInfo.hasNextPage || !pageInfo.endCursor) return all
      after = pageInfo.endCursor
    }
    throw new AppError("github", "This pull request has too many comments to read them all.", { reason: "comments_capped" })
  }

  async function readThreads(pr: PRKey): Promise<HostThread[]> {
    const [onLines, reviews, general] = await Promise.all([
      connection(pr, THREADS, rawThreads, (p) => p.data.repository.pullRequest.reviewThreads),
      connection(pr, REVIEWS, rawReviews, (p) => p.data.repository.pullRequest.reviews),
      comments(pr),
    ])
    const whole = (id: string, author: string, body: string, url: string, at: string): HostThread => ({
      id,
      path: null,
      side: "new",
      line: null,
      resolved: false,
      outdated: false,
      comments: [{ author, body, url, at }],
    })
    return [
      ...onLines.flatMap((t): HostThread[] => {
        // PENDING: a draft only its writer can see.
        const list = t.comments.nodes
          .filter((c) => c.state !== "PENDING")
          .map((c) => ({ author: c.author?.login ?? "ghost", body: c.body, url: c.url, at: c.createdAt }))
        const line = t.subjectType === "FILE" ? null : (t.line ?? t.originalLine ?? null)
        const start = t.line ? t.startLine : t.originalStartLine
        return list.length
          ? [
              {
                id: t.id,
                path: t.path,
                side: t.diffSide === "LEFT" ? "old" : "new",
                line,
                ...(line && start && start < line ? { startLine: start } : {}),
                resolved: t.isResolved,
                outdated: t.isOutdated,
                comments: list,
              },
            ]
          : []
      }),
      ...[
        ...reviews
          .filter((r) => r.state !== "PENDING" && r.body.trim())
          .map((r) => whole(r.id, r.author?.login ?? "ghost", r.body, r.url, r.submittedAt ?? "")),
        ...general.map((c) => whole(c.nodeId, c.author || "ghost", c.body, c.url, c.createdAt)),
      ].sort((a, b) => a.comments[0]!.at.localeCompare(b.comments[0]!.at)),
    ]
  }

  function threads(pr: PRKey, opts: { force?: boolean } = {}): Promise<Fetched<HostThread[]>> {
    const force = opts.force === true || posted.has(keyOf(pr))
    return shared(pr, "threads", force, async () => {
      posted.delete(keyOf(pr))
      const { entry, stale, cause } = await cached(
        pr,
        "threads",
        z.array(hostThread),
        force,
        () => true,
        () => readThreads(pr),
      )
      return fetched(entry, stale, cause)
    })
  }

  return {
    threads,
    viewer,
    details,
    files,
    diffs,
    headSha,
    commits,
    readFileAt,
    blame,
    mergeBase,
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
      const query =
        "mutation($id: ID!) { minimizeComment(input: { subjectId: $id, classifier: RESOLVED }) { minimizedComment { isMinimized } } }"
      await write(
        undefined,
        "graphql",
        { query, variables: { id: nodeId } },
        z.object({ data: z.object({ minimizeComment: z.object({}).loose() }) }),
      )
    },
    async submitReview(pr, review) {
      const base = repoPath(pr)
      const event = reviewEvent.safeParse(review.event)
      if (!event.success) throw new AppError("invalid_input", "Unknown review type.")
      if (!sha.safeParse(review.commitSha).success) throw new AppError("invalid_input", "A review must name the commit that was reviewed.")
      const body = review.body.trim() ? review.body : undefined
      if (!body && event.data !== "APPROVE") throw new AppError("invalid_input", "This kind of review needs a comment.")
      // One request for the review and all of its comments: either everything is posted or nothing.
      const comments = (review.comments ?? []).map((c) => {
        const side = c.side === "old" ? "LEFT" : "RIGHT"
        return { path: c.path, line: c.line, side, ...(c.startLine ? { start_line: c.startLine, start_side: side } : {}), body: c.body }
      })
      posted.add(keyOf(pr))
      await write(
        "POST",
        `${base}/pulls/${pr.number}/reviews`,
        { event: event.data, commit_id: review.commitSha, ...(body ? { body } : {}), ...(comments.length ? { comments } : {}) },
        z.object({}).loose(),
      )
    },
  }
}
