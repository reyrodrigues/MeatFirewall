import { expect, setDefaultTimeout, test } from "bun:test"
import { createPRSearch } from "../../src/github/index.ts"
import { fakeGh, type Rule } from "./fake-gh.ts"

setDefaultTimeout(30_000)

const repo = (full: string) => ({ name: full.split("/")[1], owner: { login: full.split("/")[0] } })
const pr = (full: string, number: number, title: string, over: Record<string, unknown> = {}) => ({
  number,
  title,
  url: `https://github.com/${full}/pull/${number}`,
  state: "OPEN",
  isDraft: false,
  updatedAt: "2026-12-01T00:00:00Z",
  author: { login: "lee" },
  repository: repo(full),
  ...over,
})
const answer = (...lists: unknown[][]) =>
  JSON.stringify({ data: Object.fromEntries(lists.map((nodes, i) => [`s${i}`, { issueCount: nodes.length, nodes }])) })
const OWN: Rule = {
  match: "affiliation=owner,organization_member",
  stdout: JSON.stringify([repo("me/tool"), repo("acme/api"), repo("acme/worker")]),
}
const SHARED: Rule = { match: "affiliation=collaborator", stdout: JSON.stringify([repo("friend/lib"), repo("acme/worker")]) }

/** The open ones are asked for at the same time as the words, in either order. */
function setup(open?: string, words?: string) {
  const fake = fakeGh()
  const time = { now: 1_000_000 }
  fake.rules(
    OWN,
    SHARED,
    ...(open ? [{ match: "is:open archived:false", stdout: open }] : []),
    ...(words ? [{ match: "graphql", stdout: words }] : []),
  )
  const all = () =>
    fake
      .calls()
      .filter((c) => c.args.includes("graphql"))
      .map((c) => Object.values(JSON.parse(c.stdin).variables as Record<string, string>))
  const searches = () => all().sort((a, b) => Number(b[0]!.includes("archived:false")) - Number(a[0]!.includes("archived:false")))
  return { ...fake, time, searches, search: createPRSearch({ tools: fake.tools, clock: { now: () => time.now } }) }
}

test("without a query: what is open where the person works, once, latest first", async () => {
  const a = pr("acme/api", 1, "Older")
  const s = setup(answer([a, {}, null], [a, pr("other/x", 9, "Asked to review", { updatedAt: "2026-12-02T00:00:00Z", isDraft: true })]))
  const { prs, more } = await s.search.find("  ")
  expect(prs.map((p) => [p.repo, p.number, p.state])).toEqual([
    ["x", 9, "draft"],
    ["api", 1, "open"],
  ])
  expect(more).toBe(false)
  // Never a search of all of GitHub.
  expect(s.searches()).toEqual([
    [
      "is:pr user:me user:acme repo:friend/lib is:open archived:false sort:updated-desc",
      "is:pr involves:@me is:open archived:false sort:updated-desc",
    ],
  ])
  await s.search.find("")
  expect(s.calls()).toHaveLength(3)
})

test("words are looked for on GitHub and, while half typed, among the open ones", async () => {
  const s = setup(
    answer([pr("acme/api", 1, "Handle retries"), pr("acme/api", 2, "Something else")], []),
    answer([pr("me/tool", 5, "Retry once", { author: null })], []),
  )
  const { prs } = await s.search.find("retr")
  expect(prs.map((p) => [p.number, p.state, p.author])).toEqual([
    [5, "open", null],
    [1, "open", "lee"],
  ])
  for (const q of s.searches().at(-1)!) expect(q).toMatch(/^is:pr (user:me user:acme repo:friend\/lib|involves:@me) retr is:open$/)
})

test("a repository's name narrows the search, and a number picks one", async () => {
  const s = setup(
    answer([], []),
    answer([pr("acme/api", 12, "Mentions 7")], [], [pr("acme/worker", 7, "This one"), pr("acme/worker", 8, "Not this")]),
  )
  const { prs } = await s.search.find("worker #7")
  expect(prs.map((p) => p.title)).toEqual(["This one", "Mentions 7"])
  expect(s.searches().at(-1)![2]).toMatch(/repo:acme\/worker .*is:open/)
})

test("a failure is said, and not kept", async () => {
  const s = setup()
  s.rules({ match: "api", code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" })
  const err = await s.search.find("x").then(
    () => undefined,
    (e) => e,
  )
  expect(err.code).toBe("gh_unauthenticated")
  s.rules(OWN, SHARED, { match: "graphql", stdout: answer([pr("acme/api", 1, "Back")], []) })
  expect((await s.search.find("")).prs).toHaveLength(1)
})

test("mine: every open one they opened, are assigned to or are asked to review, page by page, each once", async () => {
  const s = setup()
  const own = (n: number, over = {}) => {
    const { state: _s, isDraft: _d, updatedAt: _u, ...p } = pr("acme/api", n, `PR ${n}`, over)
    return { ...p, createdAt: "2026-12-01T00:00:00Z", additions: 1, deletions: 2, changedFiles: 3 }
  }
  const page = (nodes: unknown[], next: string | null = null) =>
    JSON.stringify({ data: { search: { pageInfo: { hasNextPage: Boolean(next), endCursor: next }, nodes } } })
  s.rules(
    { match: '"after":"c1"', stdout: page([own(2)]) },
    { match: "author:@me", stdout: page([own(1), {}, null], "c1") },
    { match: "assignee:@me", stdout: page([own(1), own(3, { author: null })]) },
    { match: "review-requested:@me", stdout: page([own(3), own(4)]) },
  )
  const { prs, complete } = await s.search.mine()
  expect(prs.map((p) => [p.number, p.role])).toEqual([
    [1, "author"],
    [2, "author"],
    [3, "assigned"],
    [4, "assigned"],
  ])
  // Why it waits for them, also for one of their own. A review that is asked for comes on top of being assigned.
  expect(prs.map((p) => [p.assigned ?? false, p.asked ?? false])).toEqual([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ])
  expect(prs[0]).toMatchObject({ files: 3, additions: 1, deletions: 2, createdAt: Date.parse("2026-12-01T00:00:00Z") })
  expect(complete).toEqual(["github.com"])
})
