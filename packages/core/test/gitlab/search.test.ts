import { expect, test } from "bun:test"
import { AppError, type FoundPR } from "@meatfirewall/shared"
import { createGitLabSearch } from "../../src/gitlab/index.ts"
import { createHosts } from "../../src/hosts/router.ts"
import { createSearches } from "../../src/hosts/search.ts"
import type { GitHub, MyPR, PRSearch, ToolRunner } from "../../src/ports.ts"

const urlOf = (path: string, n: number, host = "gitlab.com") => `https://${host}/${path}/-/merge_requests/${n}`
const listed = (path: string, n: number, title: string, at = "2026-12-01T00:00:00Z") => ({
  title,
  web_url: urlOf(path, n),
  draft: n === 9,
  updated_at: at,
  author: { username: "lee" },
})
type Route = (endpoint: string, input: any) => unknown

function lab(route: Route) {
  const asked: string[] = []
  const tools = {
    async run(_: string, args: string[], opts?: { input?: string }) {
      expect(args.slice(0, 3)).toEqual(["api", "--hostname", "gitlab.com"])
      const endpoint = args.find((a) => /^(groups|projects|merge_requests|graphql)/.test(a))!
      asked.push(endpoint)
      const value = route(endpoint, opts?.input && JSON.parse(opts.input))
      if (value === undefined) throw new AppError("github", "x", { exitCode: 1, stderr: "glab: 500 (HTTP 500)" })
      return { stdout: JSON.stringify(value), stderr: "" }
    },
  } as unknown as ToolRunner
  return { asked, search: createGitLabSearch({ tools, clock: { now: () => 1 }, host: "gitlab.com" }) }
}
const places: Route = (e) => {
  if (e.startsWith("groups?"))
    return [
      { id: 1, full_path: "acme" },
      { id: 2, full_path: "acme/tools" },
    ]
  if (e.startsWith("projects?"))
    return [
      { id: 11, path_with_namespace: "acme/tools/worker" },
      { id: 12, path_with_namespace: "me/notes" },
    ]
  return undefined
}

test("without a query: what is open in the person's groups and projects, each asked once", async () => {
  const { search, asked } = lab((e, i) => {
    if (e.startsWith("groups/1/")) return [listed("acme/api", 1, "Older"), listed("acme/tools/worker", 9, "Newer", "2026-12-02T00:00:00Z")]
    if (e.startsWith("projects/12/"))
      return [{ ...listed("me/notes", 3, "x"), web_url: "https://elsewhere.example/a/b/-/merge_requests/1" }]
    if (e.startsWith("merge_requests?")) return [listed("acme/api", 1, "Older")]
    return places(e, i)
  })
  const { prs, more } = await search.find("")
  expect(prs.map((p) => [p.owner, p.repo, p.number, p.state])).toEqual([
    ["acme/tools", "worker", 9, "draft"],
    ["acme", "api", 1, "open"],
  ])
  expect(more).toBe(false)
  // The group inside a group is covered by it, and all of gitlab.com is never searched.
  expect(asked.some((e) => e.startsWith("groups/2/") || e.startsWith("projects/11/"))).toBe(false)
  expect(asked.some((e) => e.startsWith("merge_requests?scope=all"))).toBe(false)
  const before = asked.length
  await search.find("")
  expect(asked).toHaveLength(before)
})

test("words are searched in titles, a project's name narrows, and a number finds that one", async () => {
  const { search, asked } = lab((e, i) => {
    if (e.includes("iids[]=7")) return [listed("acme/tools/worker", 7, "Retry twice")]
    if (e.startsWith("groups/1/") && !e.includes("search=")) return [listed("acme/api", 1, "By author")]
    return e.startsWith("groups?") || e.startsWith("projects?") ? places(e, i) : []
  })
  expect((await search.find("worker 7")).prs.map((p) => p.number)).toEqual([7])
  expect((await search.find("a&b #c")).prs).toEqual([])
  expect(asked.some((e) => e.includes("in=title&search=a%26b%20%23c"))).toBe(true)
  expect((await search.find("lee")).prs.map((p) => p.number)).toEqual([1])
})

test("a place that fails hides nothing, and when all fail it is said", async () => {
  const some = lab((e, i) => (e.startsWith("merge_requests?") ? [listed("o/r", 5, "Mine")] : places(e, i)))
  expect((await some.search.find("")).prs.map((p) => p.number)).toEqual([5])
  await expect(lab(places).search.find("")).rejects.toMatchObject({ code: "network" })
})

test("theirs: what they opened, are assigned to, or have yet to review", async () => {
  const mr = (n: number, state?: string, over = {}) => ({
    title: `T${n}`,
    webUrl: urlOf("acme/api", n),
    createdAt: "2026-12-01T00:00:00Z",
    author: { username: "lee" },
    project: { archived: false },
    diffStatsSummary: { additions: 1, deletions: 2, fileCount: 3 },
    ...(state ? { reviewers: { nodes: [{ username: "sam", mergeRequestInteraction: { reviewState: state } }] } } : {}),
    ...over,
  })
  const page = (...nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes })
  const { search } = lab(() => ({
    data: {
      currentUser: {
        username: "sam",
        authored: page(mr(1), mr(8, undefined, { project: { archived: true } })),
        assigned: page(mr(1), mr(2)),
        asked: page(mr(2, "UNREVIEWED"), mr(3, "UNREVIEWED"), mr(4, "APPROVED"), mr(5, "REQUESTED_CHANGES")),
      },
    },
  }))
  const { prs, complete } = await search.mine()
  expect(prs.map((p) => [p.number, p.role, p.assigned ?? false, p.asked ?? false])).toEqual([
    [1, "author", true, false],
    [2, "assigned", true, true],
    [3, "assigned", false, true],
  ])
  expect(prs[0]).toMatchObject({ files: 3, additions: 1, deletions: 2 })
  expect(complete).toEqual(["gitlab.com"])
})

test("colleagues: what people said on lines, without bots, replies and talk", async () => {
  const note = (body: string, minute: number, over = {}) => ({
    body,
    url: `u${minute}`,
    createdAt: `2026-12-01T00:0${minute}:00Z`,
    author: { username: "mira", bot: false },
    discussion: { id: `d${minute}` },
    position: { filePath: "a.ts" },
    ...over,
  })
  const read: number[] = []
  const { search } = lab((_, { variables }) => ({
    data: {
      project: {
        mergeRequests: {
          pageInfo: { hasNextPage: !variables.after, endCursor: "x" },
          nodes: variables.after
            ? [{ notes: { nodes: [note("Another page of them", 9)] } }]
            : [
                {
                  notes: {
                    nodes: [
                      note("A reply that is long enough", 2, { discussion: { id: "d1" } }),
                      note("Please name this better", 1),
                      note("I am a bot with opinions", 3, { author: { username: "b", bot: true } }),
                      note("On the whole pull request", 4, { position: null }),
                      note("+1", 5),
                    ],
                  },
                },
              ],
        },
      },
    },
  }))
  const all = await search.reviewComments("acme", "api", (n) => read.push(n))
  expect(all.map((c) => c.body)).toEqual(["Another page of them", "Please name this better"])
  expect(read).toEqual([4, 5])
  await expect(search.reviewComments("..", "x")).rejects.toMatchObject({ code: "invalid_input" })
})

const found = (url: string, updatedAt: string): FoundPR => ({
  url,
  owner: "o",
  repo: "r",
  number: 1,
  title: "t",
  author: null,
  state: "open",
  updatedAt,
})
const source = (prs: FoundPR[] | AppError, host = "github.com"): PRSearch => ({
  find: async () => (prs instanceof AppError ? Promise.reject(prs) : { prs, more: false }),
  mine: async () => (prs instanceof AppError ? Promise.reject(prs) : { prs: prs as unknown as MyPR[], complete: [host] }),
  reviewComments: async () => [{ author: host, body: "", path: "", hunk: "", url: "", createdAt: 0 }],
})
const joined = (github: PRSearch, gitlab: PRSearch, logins = [{ host: "gitlab.com", login: "sam" as string | null }]) =>
  createSearches({ github, gitlab: () => gitlab, logins: async () => logins })

test("both hosts are searched as one", async () => {
  const [a, b] = [found("https://github.com/o/r/pull/1", "2026-12-01"), found(urlOf("o/r", 1), "2026-12-02")]
  const both = joined(source([a]), source([b], "gitlab.com"))
  expect((await both.find("")).prs).toEqual([b, a])
  expect((await both.mine()).complete).toEqual(["github.com", "gitlab.com"])
  expect((await both.reviewComments("o", "r", undefined, "gitlab.com"))[0]!.author).toBe("gitlab.com")
  expect((await both.reviewComments("o", "r"))[0]!.author).toBe("github.com")
  await expect(both.reviewComments("o", "r", undefined, "evil.example")).rejects.toMatchObject({ code: "gh_unauthenticated" })
})

test("a host that is not set up is no failure, one that does not answer is named, and none at all is an error", async () => {
  const b = found(urlOf("o/r", 1), "2026-12-02")
  const [out, down] = [new AppError("gh_unauthenticated", "out"), new AppError("offline", "down")]
  expect(await joined(source(out), source([b], "gitlab.com")).find("")).toEqual({ prs: [b], more: false })
  expect((await joined(source(down), source([b])).find("")).failed).toEqual(["github.com"])
  expect((await joined(source([b]), source(down)).mine()).failed).toEqual(["gitlab.com"])
  await expect(joined(source(out), source(down)).find("")).rejects.toBe(down)
  // Signed out of GitLab, or without glab.
  expect((await joined(source([b]), source(down), [{ host: "gitlab.com", login: null }]).find("")).failed).toBeUndefined()
  const without = createSearches({
    github: source([b]),
    gitlab: () => source(down),
    logins: async () => Promise.reject(new Error("no glab")),
  })
  expect((await without.find("")).prs).toEqual([b])
})

test("each request goes to the host of the pull request", async () => {
  const client = (name: string) => new Proxy({}, { get: (_, method) => async () => `${name}.${String(method)}` }) as unknown as GitHub
  const hosts = createHosts({ github: client("github"), gitlab: client("gitlab") })
  const at = (url: string) => ({ id: "x", owner: "o", repo: "r", number: 1, url })
  const [gh, gl] = [at("https://github.com/o/r/pull/1"), at(urlOf("o/r", 1, "git.corp.example"))]
  expect(await hosts.viewer()).toBe("github.viewer")
  expect(await hosts.viewer({ pr: gl })).toBe("gitlab.viewer")
  for (const [name, method] of Object.entries(hosts)) {
    if (name === "viewer") continue
    const call = method as (pr: unknown) => Promise<unknown>
    expect([await call(gh), await call(gl)]).toEqual([`github.${name}`, `gitlab.${name}`])
  }
})
