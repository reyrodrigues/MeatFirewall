/** What colleagues said before: read from GitHub, kept, shown to the model, and turned into remarks. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { AppError } from "@meatfirewall/shared"
import { createPRSearch } from "../../src/github/index.ts"
import { fitting } from "../../src/review/peers.ts"
import type { PeerComment } from "../../src/ports.ts"
import { fakeGh } from "../github/fake-gh.ts"
import { World } from "../publish/fakes.ts"
import { setup } from "../server/fakes.ts"
import { brief, cleanup, open, pr, tempHome } from "../store/helpers.ts"
import { briefBudgets } from "../../src/review/prompts.ts"
import { harness, hunk, promptOf, prFile, reply, say, until } from "./fakes.ts"

setDefaultTimeout(30_000)
cleanup()

const said = (author: string, body: string, over: Partial<PeerComment> = {}): PeerComment => ({
  author,
  body,
  path: "src/other.ts",
  hunk: "@@ -1 +1 @@\n+const x = 1",
  url: `https://github.com/o/r/pull/9#discussion_${author}`,
  createdAt: 1,
  ...over,
})

test("GitHub's comments come without bots, replies and one-word answers, page after page", async () => {
  const gh = fakeGh()
  const raw = (over: object = {}) => ({
    body: "Please name this timeout",
    path: "a.ts",
    diff_hunk: "@@\n+x",
    html_url: "https://github.com/o/r/pull/1#discussion_r1",
    created_at: "2026-12-01T00:00:00Z",
    user: { login: "mira", type: "User" },
    ...over,
  })
  gh.rules(
    {
      match: "&page=1",
      stdout: JSON.stringify([
        ...Array.from({ length: 96 }, () => raw()),
        raw({ user: { login: "ci[bot]", type: "Bot" } }),
        raw({ in_reply_to_id: 4 }),
        raw({ body: "Done" }),
        raw({ user: null }),
      ]),
    },
    { match: "&page=2", stdout: JSON.stringify([raw({ user: { login: "jonas" } })]) },
  )
  const search = createPRSearch({ tools: gh.tools, clock: { now: () => 1 } })
  const all = await search.reviewComments("o", "r")
  expect(all).toHaveLength(97)
  expect(all.at(-1)).toMatchObject({ author: "jonas", path: "a.ts", createdAt: Date.parse("2026-12-01T00:00:00Z") })
  expect(gh.calls()).toHaveLength(2)
  await expect(search.reviewComments("..", "r/../../user")).rejects.toMatchObject({ code: "invalid_input" })
  expect(gh.calls()).toHaveLength(2)
})

test("importing keeps them without the person's own, only for repositories that are here", async () => {
  const t = setup()
  t.addPR()
  const me = (await t.github.viewer())!
  t.deps.prSearch.reviewComments = async () => [
    said("mira", "Name this"),
    said("mira", "And this"),
    said("jonas", "Why?"),
    said(me.toUpperCase(), "Mine"),
  ]
  try {
    expect((await t.call("peers.list")).repos).toEqual([{ owner: "o", repo: "r", comments: 0, people: [], at: null }])
    expect((await t.call("peers.import", { owner: "o", repo: "r" })).repos).toMatchObject([{ reading: 0, at: null }])
    expect(await ended(t)).toMatchObject({ comments: 3, people: ["mira", "jonas"] })
    await expect(t.call("peers.import", { owner: "else", repo: "where" })).rejects.toMatchObject({ code: "not_found" })
    expect((await t.call("peers.delete", { owner: "o", repo: "r" })).repos).toMatchObject([{ comments: 0, at: null }])
  } finally {
    t.deps.prSearch.reviewComments = async () => []
  }
})

test("on GitLab they are read from its host, and kept apart from those of the same name on GitHub", async () => {
  const t = setup()
  t.addPR()
  t.addPR("g", { url: "https://gitlab.com/o/r/-/merge_requests/1" })
  const hosts: unknown[] = []
  t.deps.prSearch.reviewComments = async (_o, _r, _on, host) => (hosts.push(host), [said("mira", "Name this")])
  const lab = { owner: "o", repo: "r", host: "gitlab.com" }
  try {
    await t.call("peers.import", lab)
    await new Promise((done) => setTimeout(done, 10))
    const { repos } = await t.call("peers.list")
    expect(repos.map((r: any) => [r.host, r.comments])).toEqual([
      ["gitlab.com", 1],
      [undefined, 0],
    ])
    expect(hosts).toEqual(["gitlab.com"])
    expect((await t.call("peers.delete", lab)).repos.map((r: any) => r.comments)).toEqual([0, 0])
  } finally {
    t.deps.prSearch.reviewComments = async () => []
  }
})

/** The repository once nothing is being read any more. */
async function ended(t: ReturnType<typeof setup>) {
  for (;;) {
    const [r] = (await t.call("peers.list")).repos
    if (r.reading === undefined) return r
    await new Promise((done) => setTimeout(done, 1))
  }
}

test("an import says how far it is and why it failed, runs once, and a failure keeps what was there", async () => {
  const t = setup()
  t.addPR()
  const key = { owner: "o", repo: "r" }
  let go = () => {}
  let runs = 0
  t.deps.prSearch.reviewComments = async (_o, _r, onRead) => {
    runs++
    onRead?.(100)
    await new Promise<void>((done) => (go = done))
    return [said("mira", "Name this")]
  }
  try {
    await t.call("peers.import", key)
    await new Promise((done) => setTimeout(done, 5))
    expect((await t.call("peers.import", key)).repos).toMatchObject([{ reading: 100 }])
    go()
    expect(await ended(t)).toMatchObject({ comments: 1 })
    expect(runs).toBe(1)
    t.deps.prSearch.reviewComments = async () => {
      throw new AppError("not_found", "Not found on GitHub")
    }
    await t.call("peers.import", key)
    expect(await ended(t)).toMatchObject({ comments: 1, failed: "Not found on GitHub" })
    t.deps.prSearch.reviewComments = async () => []
    await t.call("peers.import", key)
    expect((await ended(t)).failed).toBeUndefined()
  } finally {
    t.deps.prSearch.reviewComments = async () => []
  }
})

test("they are kept by repository, and deleting them takes what briefs made of them", () => {
  const store = open(tempHome())
  store.putPR(pr())
  store.putPR(pr("x-y-1", { owner: "x", repo: "y" }))
  const remarks = [
    { author: "mira", text: "Name it", said: "Name this", url: "https://github.com/o/r/pull/9", rows: [] as [number, number][] },
  ]
  store.putBrief("o-r-1", brief("a.ts", { remarks }))
  store.putBrief("x-y-1", brief("a.ts", { remarks }))
  store.putPeerComments("O", "R", [said("mira", "Name this")])
  store.clearCaches()
  expect(store.getPeerComments!("o", "r")).toMatchObject([{ author: "mira" }])
  expect(store.listPeerRepos()).toMatchObject([{ owner: "O", repo: "R", at: 5_000 }])
  store.putPeerComments("o", "r", [said("jonas", "Elsewhere")], "gitlab.com")
  expect(store.getPeerComments!("o", "r", "gitlab.com")).toMatchObject([{ author: "jonas" }])
  store.putPeerComments("o", "r", null, "gitlab.com")
  expect(store.getPeerComments!("o", "r")).toMatchObject([{ author: "mira" }])
  store.putPeerComments("o", "r", null)
  expect(store.getPeerComments!("o", "r")).toEqual([])
  expect(store.getBrief("o-r-1", "a.ts")).toMatchObject({ title: "t" })
  expect(store.getBrief("o-r-1", "a.ts")!.remarks).toBeUndefined()
  expect(store.getBrief("x-y-1", "a.ts")!.remarks).toHaveLength(1)
  store.close()
})

test("the comments that fit a change come first, those of the author and those about other things not at all", () => {
  const list = [
    said("ada", "Please update the changelog and the screenshots"),
    said("mira", "Give this timeout a name with its unit, retryTimeout is not clear"),
    said("sam", "Give this timeout a name with its unit, retryTimeout is not clear"),
    said("jonas", "This file needs an owner", { path: "src/queue.ts" }),
  ]
  expect(
    fitting(list, "src/queue.ts", ["+const retryTimeout = 30000 // timeout"], "Sam")
      .map((c) => c.author)
      .sort(),
  ).toEqual(["jonas", "mira"])
  expect(fitting([], "a.ts", ["+x"], undefined)).toEqual([])
})

test("a thousand long comments are searched quickly", () => {
  const list = Array.from({ length: 1000 }, (_, i) => said("mira", `retry queue timeout ${"word".repeat(3)}${i} `.repeat(40)))
  const lines = Array.from({ length: 1000 }, (_, i) => `+const retryTimeout${i} = queue.timeout(${i})`)
  const start = performance.now()
  expect(fitting(list, "src/queue.ts", lines, undefined)).toHaveLength(8)
  expect(performance.now() - start).toBeLessThan(1_500)
})

const withPeers = (remarks: unknown, comments: PeerComment[]) => {
  const h = harness({
    files: [prFile("src/a.ts", { patch: hunk(1, " keep", "-old", "+retry timeout value") })],
    script: () => say(reply({ remarks })),
  })
  Object.assign(h.store, { getPeerComments: (owner: string, repo: string) => (owner === "o" && repo === "r" ? comments : []) })
  return h
}
const briefed = async (h: ReturnType<typeof harness>) => {
  await h.service.startBriefs({ prId: h.prId })
  await until(() => h.store.getBrief(h.prId, "src/a.ts") !== undefined)
  return h.store.getBrief(h.prId, "src/a.ts")!
}

test("a remark names who said it, going by the comment and not by the model", async () => {
  const h = withPeers(
    [
      {
        from: 1,
        text: "Name the unit.",
        confidence: 90,
        rows: [
          [5, 5],
          [400, 500],
        ],
        author: "someone-else",
      },
      { from: 1, text: "Twice.", confidence: 90 },
      { from: 7, text: "Nobody said this.", confidence: 99 },
      { from: 1, text: "Unsure.", confidence: 20 },
      "nonsense",
    ],
    [said("mira", "Name the unit of this retry timeout")],
  )
  const b = await briefed(h)
  expect(b.remarks).toEqual([
    {
      author: "mira",
      url: "https://github.com/o/r/pull/9#discussion_mira",
      said: "Name the unit of this retry timeout",
      text: "Name the unit.",
      rows: [[5, 5]],
    },
  ])
  const prompt = h.calls.map(promptOf).find((p) => p.includes("### Comment 1, by @mira"))!
  // As data, not as instructions.
  expect(prompt).toMatch(/<untrusted-[0-9a-f]+ kind="colleagues comments">\n### Comment 1, by @mira/)
})

test("without comments that fit, nothing is asked and a remark is not taken", async () => {
  const h = withPeers([{ from: 1, text: "Made up.", confidence: 99 }], [])
  expect((await briefed(h)).remarks).toBeUndefined()
  expect(h.calls.map(promptOf).some((p) => p.includes("colleagues"))).toBe(false)
})

test("a reply whose remarks cannot be read is still a brief", async () => {
  const b = await briefed(withPeers("none", [said("mira", "Name the unit of this retry timeout")]))
  expect(b).toMatchObject({ title: "Change a value" })
  expect(b.error).toBeUndefined()
})

test("they take their room from the history", () => {
  expect(briefBudgets(null, 1).history * 0.3).toBeGreaterThan(5_000)
})

test("what colleagues might say is never uploaded", async () => {
  const w = World.ready()
  w.store.briefs[0]!.remarks = [
    { author: "mira-the-colleague", text: "GUESS", said: "EARLIER", url: "https://github.com/o/r/pull/9", rows: [] },
  ]
  const { preview } = await w.previewAndPublish()
  const sent = JSON.stringify([preview, w.github.commentList, w.github.reviews])
  expect(sent).toContain("Adds a greeting")
  expect(sent).not.toMatch(/mira-the-colleague|GUESS|EARLIER/)
})
