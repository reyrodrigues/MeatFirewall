/** Finding merge requests on one GitLab, through `glab`. Only for a host the person is signed in to. */
import { AppError, parseMRUrl, validGitLabRepo, type FoundPR } from "@meatfirewall/shared"
import { z } from "zod"
import { parseResponse } from "../hosts/prcache.ts"
import { kept, SHOWN, shown } from "../hosts/search.ts"
import type { Clock, MyPR, PeerComment, PRSearch, ToolRunner } from "../ports.ts"
import { classifyGlab, signedOut } from "./errors.ts"

const SCOPE_TTL_MS = 10 * 60_000
const OPEN_TTL_MS = 60_000
const TIMEOUT_MS = 30_000
/** Each is a request of its own, since searching all of gitlab.com at once takes longer than it allows. */
const MAX_GROUPS = 15
const MAX_LOOSE = 15
/** A word that names more projects than this does not narrow anything down. */
const MAX_NAMED = 5
const COMMENT_PAGES = 15
const MAX_COMMENTS = 1_000
/** "Done", "+1" and the like say nothing about code. */
const MIN_SAID = 12

const rawGroups = z.array(z.object({ id: z.number(), full_path: z.string() }))
const rawProjects = z.array(z.object({ id: z.number(), path_with_namespace: z.string() }))
const rawList = z.array(
  z.object({
    title: z.string(),
    web_url: z.string(),
    draft: z.boolean().nullish(),
    updated_at: z.string(),
    author: z.object({ username: z.string() }).nullish(),
  }),
)
const user = z.object({ username: z.string() })
const rawMine = z.object({
  title: z.string(),
  webUrl: z.string(),
  createdAt: z.string(),
  author: user.nullish(),
  project: z.object({ archived: z.boolean().nullish() }).nullish(),
  diffStatsSummary: z.object({ additions: z.number(), deletions: z.number(), fileCount: z.number() }).nullish(),
  reviewers: z
    .object({ nodes: z.array(user.extend({ mergeRequestInteraction: z.object({ reviewState: z.string().nullish() }).nullish() })) })
    .nullish(),
})
const page = z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(rawMine) })
const rawMineAnswer = z.object({
  data: z.object({ currentUser: user.extend({ authored: page, assigned: page, asked: page }).nullable() }),
})
const rawNotes = z.object({
  data: z.object({
    project: z
      .object({
        mergeRequests: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
          nodes: z.array(
            z.object({
              notes: z.object({
                nodes: z.array(
                  z.object({
                    body: z.string().nullish(),
                    url: z.string().nullish(),
                    createdAt: z.string(),
                    author: user.extend({ bot: z.boolean().nullish() }).nullish(),
                    discussion: z.object({ id: z.string() }).nullish(),
                    position: z.object({ filePath: z.string() }).nullish(),
                  }),
                ),
              }),
            }),
          ),
        }),
      })
      .nullable(),
  }),
})

const ROLE = "(state: opened, first: 100, sort: CREATED_DESC) { pageInfo { hasNextPage } nodes"
const MINE = `query { currentUser { username
  authored: authoredMergeRequests${ROLE} { ...F } }
  assigned: assignedMergeRequests${ROLE} { ...F } }
  asked: reviewRequestedMergeRequests${ROLE} { ...F reviewers { nodes { username mergeRequestInteraction { reviewState } } } } }
} }
fragment F on MergeRequest { title webUrl createdAt author { username } project { archived } diffStatsSummary { additions deletions fileCount } }`
const NOTES = `query($path: ID!, $after: String) { project(fullPath: $path) { mergeRequests(first: 20, after: $after, sort: UPDATED_DESC) {
  pageInfo { hasNextPage endCursor }
  nodes { notes(first: 100, filter: ONLY_COMMENTS) { nodes { body url createdAt author { username bot } discussion { id } position { filePath } } } }
} } }`
/** The reviewer has not answered, or was asked again since. */
const WAITS = new Set(["UNREVIEWED", "REVIEW_STARTED", "UNAPPROVED"])

export function createGitLabSearch({ tools, clock, host }: { tools: ToolRunner; clock: Clock; host: string }): PRSearch {
  async function glab<T>(args: string[], schema: z.ZodType<T>, input?: string): Promise<T> {
    try {
      const { stdout } = await tools.run("glab", ["api", "--hostname", host, ...args], { timeoutMs: TIMEOUT_MS, input })
      return parseResponse(schema, stdout, "GitLab")
    } catch (err) {
      throw classifyGlab(err, host)
    }
  }
  const get = <T>(endpoint: string, schema: z.ZodType<T>) => glab(["--method", "GET", endpoint], schema)
  const graphql = <T>(query: string, schema: z.ZodType<T>, variables: Record<string, unknown> = {}) =>
    glab(
      ["--method", "POST", "-H", "Content-Type: application/json", "graphql", "--input", "-"],
      schema,
      JSON.stringify({ query, variables }),
    )

  /** Addresses are read by the same rules as a pasted one, and only those of this host count. */
  const addressOf = (url: string) => {
    const at = parseMRUrl(url)
    return at && new URL(at.url).hostname === host ? at : undefined
  }

  /** Where the person works: their groups, each with all below it, and the projects outside of those. */
  const scope = kept(clock, SCOPE_TTL_MS, async () => {
    const [groups, projects] = await Promise.all([
      get("groups?min_access_level=10&per_page=100", rawGroups),
      get("projects?membership=true&archived=false&simple=true&order_by=last_activity_at&per_page=100", rawProjects),
    ])
    const inside = (path: string, group: string) => path.toLowerCase().startsWith(`${group.toLowerCase()}/`)
    const tops = groups.filter((g) => !groups.some((o) => inside(g.full_path, o.full_path))).slice(0, MAX_GROUPS)
    const loose = projects.filter((p) => !tops.some((g) => inside(p.path_with_namespace, g.full_path))).slice(0, MAX_LOOSE)
    return { places: [...tops.map((g) => `groups/${g.id}`), ...loose.map((p) => `projects/${p.id}`)], projects }
  })

  /** One place that refuses or is too slow does not hide the others. */
  async function lists(endpoints: string[], size: number): Promise<{ prs: FoundPR[]; more: boolean }> {
    const got = await Promise.allSettled(
      endpoints.map((e) => get(`${e}${e.includes("?") ? "&" : "?"}state=opened&order_by=updated_at&per_page=${size}`, rawList)),
    )
    const failed = got.find((r) => r.status === "rejected")
    if (failed && got.every((r) => r.status === "rejected")) throw failed.reason
    const found = new Map<string, FoundPR>()
    for (const r of got) {
      for (const m of r.status === "fulfilled" ? r.value : []) {
        const at = addressOf(m.web_url)
        if (!at) continue
        const { url, owner, repo, number } = at
        const state = m.draft ? "draft" : "open"
        found.set(url, { url, owner, repo, number, title: m.title, author: m.author?.username ?? null, state, updatedAt: m.updated_at })
      }
    }
    return { prs: [...found.values()], more: got.some((r) => r.status === "fulfilled" && r.value.length >= size) }
  }
  const open = kept(clock, OPEN_TTL_MS, async () => {
    const { places } = await scope()
    const theirs = ["merge_requests?scope=created_by_me", "merge_requests?scope=assigned_to_me"]
    return lists([...places.map((p) => `${p}/merge_requests?scope=all`), ...theirs], 100)
  })

  return {
    async mine() {
      const { currentUser: me } = (await graphql(MINE, rawMineAnswer)).data
      if (!me) throw signedOut(host)
      const all = new Map<string, MyPR>()
      const add = (list: z.infer<typeof page>, role: MyPR["role"], also: Partial<MyPR>) => {
        for (const m of list.nodes) {
          const at = addressOf(m.webUrl)
          if (!at || m.project?.archived) continue
          const { url, owner, repo, number } = at
          // Their own first: one they opened and are assigned to is theirs.
          const known = all.get(url) ?? {
            ...{ url, owner, repo, number, role, title: m.title, author: m.author?.username ?? null },
            files: m.diffStatsSummary?.fileCount ?? 0,
            additions: m.diffStatsSummary?.additions ?? 0,
            deletions: m.diffStatsSummary?.deletions ?? 0,
            createdAt: Date.parse(m.createdAt),
          }
          all.set(url, { ...known, ...also })
        }
      }
      add(me.authored, "author", {})
      add(me.assigned, "assigned", { assigned: true })
      // GitLab keeps a reviewer on the list after they have answered.
      const waits = me.asked.nodes.filter((m) => {
        const state = m.reviewers?.nodes.find((r) => r.username === me.username)?.mergeRequestInteraction?.reviewState
        return !state || WAITS.has(state)
      })
      add({ ...me.asked, nodes: waits }, "assigned", { asked: true })
      const whole = ![me.authored, me.assigned, me.asked].some((l) => l.pageInfo.hasNextPage)
      return { prs: [...all.values()], complete: whole ? [host] : [] }
    },

    async find(query) {
      const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
      const list = open()
      if (!words.length) {
        const { prs, more } = await list
        return shown(prs, more, () => 0)
      }
      // Rejects with the reason below, where it is awaited.
      list.catch(() => {})

      const { places, projects } = await scope()
      // "worker retries": the word that names a project narrows the search to it, and the others are looked for there.
      const narrow = words
        .map((w) => ({ w, at: w.length > 1 ? projects.filter((p) => p.path_with_namespace.toLowerCase().includes(w)) : [] }))
        .filter((x) => x.at.length && x.at.length <= MAX_NAMED)
        .sort((a, b) => a.at.length - b.at.length)[0]
      const numbers = new Set(words.flatMap((w) => /^[#!]?(\d{1,9})$/.exec(w)?.[1] ?? []).map(Number))
      const rest = words.filter((w) => w !== narrow?.w && !/^[#!]?\d+$/.test(w))
      const title = (text: string) => (text ? `&in=title&search=${encodeURIComponent(text)}` : "")
      const remote = await lists(
        [
          ...places.map((p) => `${p}/merge_requests?scope=all${title(words.join(" "))}`),
          ...(narrow?.at ?? []).flatMap((p) => {
            const base = `projects/${p.id}/merge_requests?scope=all`
            return [`${base}${title(rest.join(" "))}`, ...[...numbers].map((n) => `${base}&iids[]=${n}`)]
          }),
        ],
        SHOWN,
      )
      // The open ones are here already, so they are also matched by project and author.
      const hasAll = (p: FoundPR) => {
        const text = `${p.owner}/${p.repo} #${p.number} !${p.number} ${p.title} ${p.author ?? ""}`.toLowerCase()
        return words.every((w) => text.includes(w))
      }
      const { prs: known } = await list
      const all = new Map([...remote.prs, ...known.filter(hasAll)].map((p) => [p.url, p]))
      const wanted = [...all.values()].filter(
        (p) => !narrow || !numbers.size || numbers.has(p.number) || [...numbers].some((n) => p.title.includes(String(n))),
      )
      return shown(wanted, remote.more && !(narrow && numbers.size), (p) => (numbers.has(p.number) ? 0 : hasAll(p) ? 1 : 2))
    },

    async reviewComments(owner, repo, onRead) {
      if (!validGitLabRepo(owner, repo)) throw new AppError("invalid_input", "That is not a project on GitLab.")
      const all: PeerComment[] = []
      let looked = 0
      let after: string | null = null
      for (let n = 0; n < COMMENT_PAGES && looked < MAX_COMMENTS; n++) {
        const answer: z.infer<typeof rawNotes> = await graphql(NOTES, rawNotes, { path: `${owner}/${repo}`, after })
        const { project } = answer.data
        if (!project) throw new AppError("not_found", "Not found on GitLab, or your glab account cannot see it.")
        const { nodes, pageInfo } = project.mergeRequests
        for (const { notes } of nodes) {
          // The first of a conversation is the comment, the others are replies.
          const begun = new Set<string>()
          for (const c of [...notes.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
            if (!c.position) continue
            looked++
            const reply = c.discussion && begun.has(c.discussion.id)
            if (c.discussion) begun.add(c.discussion.id)
            const body = (c.body ?? "").trim()
            if (reply || !c.author || c.author.bot || !c.url || body.length < MIN_SAID) continue
            all.push({
              author: c.author.username,
              body: body.slice(0, 2_000),
              path: c.position.filePath,
              // GitLab does not give the code with it.
              hunk: "",
              url: c.url,
              createdAt: Date.parse(c.createdAt) || 0,
            })
          }
        }
        onRead?.(looked)
        if (!pageInfo.hasNextPage || !pageInfo.endCursor) break
        after = pageInfo.endCursor
      }
      return all.sort((a, b) => b.createdAt - a.createdAt)
    },
  }
}
