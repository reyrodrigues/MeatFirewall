/**
 * Finds pull requests on GitHub. A plain search covers every public repository there is, so this one is
 * kept to the repositories the person owns, shares or works on, plus pull requests elsewhere that involve them.
 */
import type { FoundPR } from "@meatfirewall/shared"
import { z } from "zod"
import { parseResponse } from "../hosts/prcache.ts"
import type { Clock, MyPR, PeerComment, PRSearch, ToolRunner } from "../ports.ts"
import { classifyGh } from "./errors.ts"
import { validRepo } from "./url.ts"
import { AppError } from "@meatfirewall/shared"

const SCOPE_TTL_MS = 10 * 60_000
const OPEN_TTL_MS = 60_000
const TIMEOUT_MS = 20_000
/** Of 100 repositories each. */
const MAX_REPO_PAGES = 10
const SHOWN = 20
/** A word that is in more repository names than this says little about which one is meant. */
const MAX_NAMED = 8

const rawRepos = z.array(z.object({ name: z.string(), owner: z.object({ login: z.string() }) }))
const rawPR = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  author: z.object({ login: z.string() }).nullish(),
  repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
})
// Anything that is not a pull request comes back as {}.
const rawFound = z.object({
  data: z.record(z.string(), z.object({ issueCount: z.number(), nodes: z.array(z.union([rawPR, z.object({}).strict(), z.null()])) })),
})

const FIELDS =
  "issueCount nodes { ... on PullRequest { number title url state isDraft updatedAt author { login } repository { name owner { login } } } }"

const rawMine = z.object({
  data: z.object({
    search: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      nodes: z.array(
        z.union([
          z.object({
            number: z.number(),
            title: z.string(),
            url: z.string(),
            createdAt: z.string(),
            additions: z.number(),
            deletions: z.number(),
            changedFiles: z.number(),
            author: z.object({ login: z.string() }).nullish(),
            repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
          }),
          z.object({}).strict(),
          z.null(),
        ]),
      ),
    }),
  }),
})
const MINE = `query($q: String!, $after: String) { search(type: ISSUE, first: 100, query: $q, after: $after) { pageInfo { hasNextPage endCursor }
  nodes { ... on PullRequest { number title url createdAt additions deletions changedFiles author { login } repository { name owner { login } } } } } }`
/** Of 100 each. GitHub's search never gives more than 1,000. */
const MAX_MINE_PAGES = 10

const rawComments = z.array(
  z.object({
    body: z.string().nullish(),
    path: z.string(),
    diff_hunk: z.string().nullish(),
    html_url: z.string(),
    created_at: z.string(),
    in_reply_to_id: z.number().nullish(),
    user: z.object({ login: z.string(), type: z.string().nullish() }).nullish(),
  }),
)
/** Of 100 each, newest first. What people care about shows in what they said lately. */
const MAX_COMMENT_PAGES = 10
const COMMENTS_TIMEOUT_MS = 60_000
/** "Done", "+1" and the like say nothing about code. */
const MIN_SAID = 12

/** Repositories to search, as GitHub's search words. */
interface Scope {
  all: string
  repos: string[]
}

const nameOf = (p: FoundPR) => `${p.owner}/${p.repo}`.toLowerCase()
const lower = (text: string) => text.toLowerCase()

export function createPRSearch({ tools, clock }: { tools: ToolRunner; clock: Clock }): PRSearch {
  /** Kept while it is fresh, shared while it is on its way, and forgotten when it failed. */
  function kept<T>(ttl: number, load: () => Promise<T>): () => Promise<T> {
    let last: { at: number; value: Promise<T> } | undefined
    return () => {
      if (last && clock.now() - last.at < ttl) return last.value
      const mine = { at: clock.now(), value: load() }
      last = mine
      mine.value.catch(() => last === mine && (last = undefined))
      return mine.value
    }
  }

  async function gh<T>(args: string[], schema: z.ZodType<T>, input?: string, timeoutMs = TIMEOUT_MS): Promise<T> {
    try {
      const { stdout } = await tools.run("gh", ["api", "--hostname", "github.com", ...args], { timeoutMs, input })
      return parseResponse(schema, stdout, "GitHub")
    } catch (err) {
      throw classifyGh(err)
    }
  }

  async function repos(affiliation: string) {
    const all: { owner: string; repo: string }[] = []
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const batch = await gh(["--method", "GET", `user/repos?affiliation=${affiliation}&sort=pushed&per_page=100&page=${page}`], rawRepos)
      all.push(...batch.map((r) => ({ owner: r.owner.login, repo: r.name })).filter((r) => validRepo(r.owner, r.repo)))
      if (batch.length < 100) break
    }
    return all
  }

  const scope = kept(SCOPE_TTL_MS, async (): Promise<Scope> => {
    const [own, shared] = await Promise.all([repos("owner,organization_member"), repos("collaborator")])
    const owners = [...new Set(own.map((r) => r.owner))]
    const theirs = shared.filter((r) => !owners.includes(r.owner))
    // Several of these in one search mean any of them.
    const words = [...owners.map((o) => `user:${o}`), ...theirs.map((r) => `repo:${r.owner}/${r.repo}`)]
    return { all: words.join(" "), repos: [...own, ...shared].map((r) => `${r.owner}/${r.repo}`) }
  })

  /** Runs several searches in one request. */
  async function run(searches: string[], first: number): Promise<{ prs: FoundPR[]; more: boolean }> {
    const names = searches.map((_, i) => `s${i}`)
    const query = `query(${names.map((n) => `$${n}: String!`).join(", ")}) { ${names.map((n) => `${n}: search(type: ISSUE, first: ${first}, query: $${n}) { ${FIELDS} }`).join(" ")} }`
    const { data } = await gh(
      ["graphql", "--input", "-"],
      rawFound,
      JSON.stringify({ query, variables: Object.fromEntries(searches.map((s, i) => [`s${i}`, s])) }),
    )
    const found = new Map<string, FoundPR>()
    let more = false
    for (const n of names) {
      const { issueCount, nodes } = data[n] ?? { issueCount: 0, nodes: [] }
      if (issueCount > nodes.length) more = true
      for (const p of nodes) {
        if (!p || !("url" in p)) continue
        found.set(p.url, {
          url: p.url,
          owner: p.repository.owner.login,
          repo: p.repository.name,
          number: p.number,
          title: p.title,
          author: p.author?.login ?? null,
          state: p.isDraft ? "draft" : "open",
          updatedAt: p.updatedAt,
        })
      }
    }
    return { prs: [...found.values()], more }
  }

  const base = (s: Scope, rest: string) => [...(s.all ? [`is:pr ${s.all} ${rest}`] : []), `is:pr involves:@me ${rest}`]
  const open = kept(OPEN_TTL_MS, async () => run(base(await scope(), "is:open archived:false sort:updated-desc"), 100))

  async function openOnes(who: string, role: MyPR["role"]): Promise<{ prs: MyPR[]; complete: boolean }> {
    const prs: MyPR[] = []
    let after: string | null = null
    for (let page = 0; page < MAX_MINE_PAGES; page++) {
      const body: string = JSON.stringify({ query: MINE, variables: { q: `is:pr is:open archived:false ${who} sort:created-desc`, after } })
      const { data }: z.infer<typeof rawMine> = await gh(["graphql", "--input", "-"], rawMine, body)
      for (const p of data.search.nodes) {
        if (!p || !("url" in p) || !validRepo(p.repository.owner.login, p.repository.name)) continue
        prs.push({
          url: p.url,
          owner: p.repository.owner.login,
          repo: p.repository.name,
          number: p.number,
          title: p.title,
          author: p.author?.login ?? null,
          files: p.changedFiles,
          additions: p.additions,
          deletions: p.deletions,
          createdAt: Date.parse(p.createdAt),
          role,
        })
      }
      if (!data.search.pageInfo.hasNextPage) return { prs, complete: true }
      after = data.search.pageInfo.endCursor
    }
    return { prs, complete: false }
  }

  return {
    async mine() {
      const lists = await Promise.all([
        openOnes("author:@me", "author"),
        openOnes("assignee:@me", "assigned"),
        openOnes("review-requested:@me", "assigned"),
      ])
      const all = new Map<string, MyPR>()
      // Their own first: one they opened and are assigned to is theirs.
      for (const p of lists.flatMap((l) => l.prs)) if (!all.has(p.url)) all.set(p.url, p)
      for (const p of lists[1].prs) all.set(p.url, { ...all.get(p.url)!, assigned: true })
      for (const p of lists[2].prs) all.set(p.url, { ...all.get(p.url)!, asked: true })
      return { prs: [...all.values()], complete: lists.every((l) => l.complete) }
    },

    async reviewComments(owner, repo, onRead) {
      // Both end up in an API path.
      if (!validRepo(owner, repo)) throw new AppError("invalid_input", "That is not a repository on GitHub.")
      const all: PeerComment[] = []
      let looked = 0
      for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
        const batch = await gh(
          ["--method", "GET", `repos/${owner}/${repo}/pulls/comments?sort=created&direction=desc&per_page=100&page=${page}`],
          rawComments,
          undefined,
          COMMENTS_TIMEOUT_MS,
        )
        looked += batch.length
        onRead?.(looked)
        for (const c of batch) {
          const body = (c.body ?? "").trim()
          if (!c.user || c.user.type === "Bot" || c.user.login.endsWith("[bot]") || c.in_reply_to_id || body.length < MIN_SAID) continue
          all.push({
            author: c.user.login,
            body: body.slice(0, 2_000),
            path: c.path,
            hunk: (c.diff_hunk ?? "").slice(-600),
            url: c.html_url,
            createdAt: Date.parse(c.created_at) || 0,
          })
        }
        if (batch.length < 100) break
      }
      return all
    },

    async find(query) {
      const words = query.trim().split(/\s+/).filter(Boolean)
      const list = open()
      if (!words.length) {
        const { prs, more } = await list
        return shown(prs, more, () => 0)
      }
      // Rejects with the reason below, where it is awaited.
      list.catch(() => {})

      const s = await scope()
      // "worker retries": the word that names a repository narrows the search to it, and the others are looked for there.
      const named = (w: string) => s.repos.filter((r) => lower(r).includes(lower(w)))
      const narrow = words
        .map((w) => ({ w, repos: w.length > 1 ? named(w) : [] }))
        .filter((x) => x.repos.length && x.repos.length <= MAX_NAMED)
        .sort((a, b) => a.repos.length - b.repos.length)[0]
      const rest = narrow ? words.filter((w) => w !== narrow.w) : []
      const numbers = new Set(
        words
          .map((w) => /^#?(\d{1,9})$/.exec(w)?.[1])
          .filter(Boolean)
          .map(Number),
      )

      const remote = await run(
        [
          ...base(s, `${words.join(" ")} is:open`),
          // A number is not text that GitHub finds, so with one the repository's latest are looked through.
          ...(narrow
            ? [
                `is:pr ${narrow.repos.map((r) => `repo:${r}`).join(" ")} ${rest.filter((w) => !/^#?\d+$/.test(w)).join(" ")} is:open sort:updated-desc`,
              ]
            : []),
        ],
        numbers.size && narrow ? 100 : SHOWN,
      )
      // GitHub finds whole words only. The open ones are here already, so they are also matched while a word is being typed.
      const terms = words.map(lower)
      const hasAll = (p: FoundPR) => terms.every((t) => `${nameOf(p)} #${p.number} ${lower(p.title)} ${lower(p.author ?? "")}`.includes(t))
      const { prs: known } = await list
      const all = new Map([...remote.prs, ...known.filter(hasAll)].map((p) => [p.url, p]))
      const wanted = [...all.values()].filter(
        (p) => !narrow || !numbers.size || numbers.has(p.number) || [...numbers].some((n) => p.title.includes(String(n))),
      )
      return shown(wanted, remote.more && !(narrow && numbers.size), (p) => (numbers.has(p.number) ? 0 : hasAll(p) ? 1 : 2))
    },
  }
}

/** Best match first, then the latest. */
function shown(prs: FoundPR[], more: boolean, rank: (p: FoundPR) => number) {
  const sorted = [...prs].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))
  return { prs: sorted.slice(0, SHOWN), more: more || sorted.length > SHOWN }
}
