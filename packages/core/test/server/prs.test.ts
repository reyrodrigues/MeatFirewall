import { describe, expect, test } from "bun:test"
import { AppError, type Brief } from "@meatfirewall/shared"
import { deferred, diffOf, file, setup } from "./fakes.ts"
import { parsePRUrl } from "../../src/server/prs.ts"
import type { MyPR } from "../../src/ports.ts"

const brief = (path: string, severity: number, diffHash: string): Brief => ({
  v: 2,
  path,
  lowTouch: false,
  severity,
  title: "t",
  what: "w",
  why: "y",
  intent: "matches",
  concerns: [],
  steps: [],
  sessions: [],
  diffHash,
  origin: "local",
  createdAt: 1,
})
const PR = { prId: "o-r-1" }
const row = (view: any, path: string) => view.files.find((f: any) => f.path === path)
const big = (path: string, lines: number) => diffOf(path, Array.from({ length: lines }, (_, i) => `+${i}`).join("\n"))

describe("prs.get", () => {
  test("composes files, sessions, viewer and self-review", async () => {
    const t = setup()
    t.addPR("o-r-1", { sessions: [{ agent: "claude-code", sessionId: "s1", recordedAt: 1, evidence: ["mentions PR"] }] })
    t.github.info.author = "Rey"
    t.github.list = [
      file("big.ts", { additions: 900, deletions: 101 }),
      file("moved.ts", { status: "renamed", previousPath: "old.ts", additions: 0, deletions: 0 }),
      file("bun.lock"),
      file("img.png", { patch: undefined, additions: 0, deletions: 0 }),
    ]
    t.github.diff = {
      "big.ts": big("big.ts", 25),
      "moved.ts": "diff --git a/old.ts b/moved.ts\nsimilarity index 100%\nrename from old.ts\nrename to moved.ts",
    }
    t.sessions.map = {
      byFile: { "big.ts": [{ agent: "claude-code", sessionId: "s1", edits: 2, shellMentions: 0, touches: [] }] },
      sessionHits: { "claude-code:s1": 1 },
    }
    t.sessions.messages = [{ ref: t.store.getPR("o-r-1")!.sessions[0]!, messages: [{ role: "user", text: "  please add it  " }] }]
    const view = await t.call("prs.get", PR)
    expect(view.viewer).toEqual({ login: "rey", isAuthor: true })
    expect(view.sessions).toEqual([
      { agent: "claude-code", sessionId: "s1", touchedFiles: 1, evidence: ["mentions PR"], firstAsk: "please add it" },
    ])
    expect(row(view, "big.ts")).toMatchObject({
      large: true,
      sessionCount: 1,
      sessionIds: [expect.any(String)],
      lowTouch: false,
      progress: { current: 0, reviewed: [], total: 3 },
    })
    expect(row(view, "moved.ts")).toMatchObject({ pureRename: true, lowTouch: true, previousPath: "old.ts" })
    expect(row(view, "bun.lock").lowTouch).toBe(false)
    expect(row(view, "img.png")).toMatchObject({ hasDiff: false, lowTouch: false })
    expect(view.stale).toBe(false)
    expect(view.error).toBeNull()
  })

  test("orders least severe first, unbriefed in the middle, low touch last, ignoring outdated briefs", async () => {
    const t = setup()
    t.addPR()
    t.store.updateSettings({ lowTouchPatterns: ["yarn.lock"] })
    const names = ["high.ts", "none.ts", "low.ts", "yarn.lock", "outdated.ts"]
    t.github.list = names.map((n) => file(n))
    t.github.diff = Object.fromEntries(names.map((n) => [n, diffOf(n)]))
    const hashes = Object.fromEntries((await t.call("prs.get", PR)).files.map((f: any) => [f.path, f.diffHash]))
    t.store.putBrief("o-r-1", brief("high.ts", 4, hashes["high.ts"]))
    t.store.putBrief("o-r-1", brief("low.ts", 1, hashes["low.ts"]))
    t.store.putBrief("o-r-1", brief("outdated.ts", 5, "old"))
    expect((await t.call("prs.get", PR)).order).toEqual(["low.ts", "none.ts", "outdated.ts", "high.ts", "yarn.lock"])
  })

  test("applies the user's low-touch patterns", async () => {
    const t = setup()
    t.addPR()
    t.store.updateSettings({ lowTouchPatterns: ["*.ts"] })
    expect((await t.call("prs.get", PR)).files.every((f: any) => f.lowTouch)).toBe(true)
  })

  test("counts remote context and reused briefs", async () => {
    const t = setup({
      remoteContext: {
        brief: (_, path) => (path === "a.ts" ? brief("a.ts", 1, "x") : undefined),
        fileHistory: () => undefined,
        forReviewer: () => ({ note: "start here", flags: [{ path: "a.ts", note: "look", diffHash: "old" }], comments: [] }),
        digest: () => undefined,
        asks: () => undefined,
      },
    })
    t.addPR()
    t.store.putRemoteContext("o-r-1", { url: "u", author: "bot", updatedAt: "now", context: { files: { "a.ts": {} }, sessions: [{}, {}] } })
    expect((await t.call("prs.get", PR)).remoteContext).toEqual({
      url: "u",
      author: "bot",
      updatedAt: "now",
      files: 1,
      sessions: 2,
      reusedBriefs: 1,
      note: "start here",
      flags: [],
      comments: [],
    })
  })

  test("returns cached data with an error when GitHub or gh is unavailable", async () => {
    const t = setup()
    t.addPR()
    t.github.stale = true
    const view = await t.call("prs.get", PR)
    expect(view).toMatchObject({ stale: true, error: { code: "offline" } })
    expect(view.files).toHaveLength(2)
    delete t.tools.paths.gh
    expect((await t.call("prs.get", PR)).error.code).toBe("tool_missing")
  })

  test("never fails when nothing can be fetched, and does not leak internal errors", async () => {
    const t = setup()
    t.addPR()
    const gone = new AppError("tool_missing", "gh was not found")
    t.github.fail = { details: gone, files: gone, diffs: gone, viewer: gone }
    t.sessions.fail = true
    const view = await t.call("prs.get", PR)
    expect(view).toMatchObject({ details: null, files: [], viewer: null, error: { code: "tool_missing" } })
    t.github.fail = { details: new Error("token ghp_abcdefgh12345678") }
    const second = await t.call("prs.get", PR)
    expect(second.error.code).toBe("internal")
    expect(JSON.stringify([second, t.logs])).not.toMatch(/ghp_|secret transcript/)
  })

  test("falls back to the API patch when GitHub refuses the diff", async () => {
    const t = setup()
    t.addPR()
    t.github.fail = { diffs: new AppError("github", "diff too large") }
    const view = await t.call("prs.get", PR)
    expect(view.error).toBeNull()
    expect(row(view, "a.ts").hasDiff).toBe(true)
    expect((await t.call("verdicts.set", { ...PR, path: "a.ts", verdict: "approved" })).verdict.diffHash).toBe(row(view, "a.ts").diffHash)
  })

  test("shares one GitHub request between concurrent calls, and a forced one is not satisfied by a cached read", async () => {
    const t = setup()
    t.addPR()
    const gate = deferred()
    t.github.gate = { details: gate.promise, files: gate.promise, diffs: gate.promise }
    const a = t.call("prs.get", PR)
    const b = t.call("prs.get", PR)
    const c = t.call("files.diff", { ...PR, path: "a.ts" })
    const forced = t.call("prs.refresh", PR)
    const after = t.call("prs.get", PR)
    // Everything asked for so far: one cached read and one forced read of each kind.
    expect(t.github.calls.filter((x) => x.kind === "files")).toEqual([
      { kind: "files", force: false },
      { kind: "files", force: true },
    ])
    expect(t.github.count("details")).toBe(2)
    gate.resolve()
    await Promise.all([a, b, c, forced, after])
  })

  test("unknown PR is not_found, including one removed while loading", async () => {
    const t = setup()
    await expect(t.call("prs.get", PR)).rejects.toMatchObject({ code: "not_found" })
    t.addPR()
    const gate = deferred()
    t.github.gate = { files: gate.promise }
    const pending = t.call("prs.get", PR)
    await t.call("prs.remove", PR)
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("search.pr", () => {
  test("leaves out briefs of an older diff, and says when GitHub gave no diff", async () => {
    const t = setup()
    t.addPR()
    const { diffHash } = await t.call("files.diff", { ...PR, path: "a.ts" })
    t.store.putBrief("o-r-1", { ...brief("a.ts", 1, diffHash), why: "for the sprockets" })
    t.store.putBrief("o-r-1", { ...brief("b.ts", 1, "old"), why: "for the sprockets" })
    const found = await t.call("search.pr", { ...PR, query: "sprocket" })
    expect(found).toMatchObject({ more: false, noDiff: false, hits: [{ kind: "brief", path: "a.ts" }] })
    expect((await t.call("search.pr", { ...PR, query: "x" })).hits.map((h: { path: string }) => h.path)).toEqual(["a.ts", "b.ts"])
  })
})

describe("verdicts and staleness", () => {
  const set = (t: ReturnType<typeof setup>, verdict: string, note?: string) =>
    t.call("verdicts.set", { ...PR, path: "a.ts", verdict, note })

  test("a changed diff makes the verdict stale", async () => {
    const t = setup()
    t.addPR()
    await t.call("prs.get", PR)
    await set(t, "changes", "  fix this ")
    let view = await t.call("prs.get", PR)
    expect(row(view, "a.ts")).toMatchObject({ verdictStale: false, verdict: { note: "fix this", diffHash: row(view, "a.ts").diffHash } })
    t.github.diff["a.ts"] = diffOf("a.ts", "+new code")
    view = await t.call("prs.refresh", PR)
    expect(row(view, "a.ts").verdictStale).toBe(true)
    expect(row(view, "b.ts").verdictStale).toBe(false)
  })

  test("a verdict is for the diff the person saw, even if a push lands first", async () => {
    const t = setup()
    t.addPR()
    await t.call("files.diff", { ...PR, path: "a.ts" })
    t.github.diff["a.ts"] = diffOf("a.ts", "+pushed meanwhile")
    await set(t, "approved")
    expect(row(await t.call("prs.get", PR), "a.ts").verdictStale).toBe(true)
    // Once the new diff has been shown, approving it counts.
    await t.call("files.diff", { ...PR, path: "a.ts" })
    await set(t, "approved")
    expect(row(await t.call("prs.get", PR), "a.ts").verdictStale).toBe(false)
  })

  test("an explicit diffHash wins, so another window showing newer code cannot approve it by accident", async () => {
    const t = setup()
    t.addPR()
    const old = await t.call("files.diff", { ...PR, path: "a.ts" })
    t.github.diff["a.ts"] = diffOf("a.ts", "+pushed meanwhile")
    await t.call("files.diff", { ...PR, path: "a.ts" })
    await t.call("verdicts.set", { ...PR, path: "a.ts", verdict: "approved", diffHash: old.diffHash })
    expect(row(await t.call("prs.get", PR), "a.ts").verdictStale).toBe(true)
  })

  test("a file without a diff goes stale when its content changes", async () => {
    const t = setup()
    t.addPR()
    const image = { path: "logo.png", status: "modified", additions: 0, deletions: 0, sha: "1111" }
    t.github.list.push(image)
    const seen = await t.call("files.diff", { ...PR, path: "logo.png" })
    expect(seen.diff).toBeNull()
    await t.call("verdicts.set", { ...PR, path: "logo.png", verdict: "approved", diffHash: seen.diffHash })
    expect(row(await t.call("prs.get", PR), "logo.png").verdictStale).toBe(false)
    image.sha = "2222"
    expect(row(await t.call("prs.refresh", PR), "logo.png").verdictStale).toBe(true)
  })

  test("offline: verdicts cannot be confirmed, and new ones need a diff", async () => {
    const t = setup()
    t.addPR()
    await set(t, "approved")
    t.github.fail = { diffs: new AppError("offline", "Offline") }
    const view = await t.call("prs.get", PR)
    expect(view.error.code).toBe("offline")
    expect(row(view, "a.ts").verdictStale).toBe(true)

    const fresh = setup()
    fresh.addPR()
    fresh.github.fail = { diffs: new AppError("offline", "Offline") }
    await expect(set(fresh, "approved")).rejects.toMatchObject({ code: "offline" })
    expect(fresh.store.listFileStates("o-r-1")).toEqual([])
    expect(await set(fresh, "none")).toEqual({ verdict: null })
  })

  test("quick changes of mind land in the order made", async () => {
    const t = setup()
    t.addPR()
    const gate = deferred()
    t.github.gate = { diffs: gate.promise }
    const first = set(t, "approved")
    const second = set(t, "none")
    gate.resolve()
    await Promise.all([first, second])
    expect(t.store.listFileStates("o-r-1")[0]!.verdict).toBeUndefined()
  })

  test("rapid verdicts on different files all survive, and a removed PR gets no orphan state", async () => {
    const t = setup()
    t.addPR()
    await Promise.all(["a.ts", "b.ts"].map((path) => t.call("verdicts.set", { ...PR, path, verdict: "approved" })))
    expect(t.store.listFileStates("o-r-1").filter((s) => s.verdict)).toHaveLength(2)
    t.addPR("o-r-2")
    const gate = deferred()
    t.github.gate = { diffs: gate.promise }
    const pending = t.call("verdicts.set", { prId: "o-r-2", path: "a.ts", verdict: "approved" })
    await t.call("prs.remove", { prId: "o-r-2" })
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ code: "not_found" })
    expect(t.store.listFileStates("o-r-2")).toEqual([])
    await expect(t.call("verdicts.set", { ...PR, path: "nope.ts", verdict: "approved" })).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("files", () => {
  const large = () => {
    const t = setup()
    t.addPR()
    t.github.list = [file("a.ts", { additions: 2000 })]
    t.github.diff = { "a.ts": big("a.ts", 28) }
    return t
  }
  const A = { ...PR, path: "a.ts" }

  test("focus saves position and chunk progress", async () => {
    const t = large()
    await Promise.all([t.call("files.focus", { ...A, markReviewed: 1 }), t.call("files.focus", { ...A, markReviewed: 0, chunkIndex: 99 })])
    expect((await t.call("files.focus", { ...A, markReviewed: 42 })).progress).toMatchObject({ current: 2, reviewed: [0, 1], total: 3 })
    expect(t.store.getPR("o-r-1")!.autopilotPath).toBe("a.ts")
  })

  test("progress follows the content when the chunk count changes", async () => {
    const t = large()
    await t.call("files.focus", { ...A, chunkIndex: 2, markReviewed: 1 })
    t.github.diff["a.ts"] = big("a.ts", 48)
    // The second chunk is the same ten lines as before; the file only grew below it.
    expect(row(await t.call("prs.get", PR), "a.ts").progress).toMatchObject({ current: 2, reviewed: [1], total: 5 })
    expect((await t.call("files.diff", A)).progress).toMatchObject({ current: 2, reviewed: [1], total: 5 })
    expect(t.store.listFileStates("o-r-1")[0]!.progress!.total).toBe(5)
  })

  test("small files have no progress; focus works offline", async () => {
    const t = setup()
    t.addPR()
    expect(await t.call("files.diff", A)).toMatchObject({ large: false, chunks: [], progress: null })
    t.github.fail = { files: new AppError("offline", "Offline") }
    expect(await t.call("files.focus", A)).toEqual({ progress: null })
    expect(t.store.getPR("o-r-1")!.autopilotPath).toBe("a.ts")
  })

  test("sessions and reviewed flag", async () => {
    const t = setup()
    t.addPR()
    expect(await t.call("files.sessions", A)).toEqual({ sessions: [] })
    await t.call("files.setReviewed", { ...A, reviewed: true })
    expect(row(await t.call("prs.get", PR), "a.ts").reviewed).toBe(true)
  })
})

describe("adding, listing and discovery", () => {
  test("accepts only GitHub pull request URLs", () => {
    expect(parsePRUrl(" https://github.com/o/r.js/pull/12/files?x=1 ")).toMatchObject({
      owner: "o",
      repo: "r.js",
      number: 12,
      url: "https://github.com/o/r.js/pull/12",
    })
    for (const bad of [
      "nope",
      "https://evil.com/github.com/o/r/pull/1",
      "https://github.com.evil.com/o/r/pull/1",
      "file://github.com/o/r/pull/1",
      "https://github.com/o/r/issues/1",
      "https://github.com/o/r/pull/0",
      "https://github.com/o/../pull/1",
    ]) {
      expect(parsePRUrl(bad)).toBeUndefined()
      // Names the GitHub client would refuse on every later request.
      for (const bad of [
        "https://github.com/-o/r/pull/1",
        "https://github.com/a.b/r/pull/1",
        `https://github.com/o/${"r".repeat(101)}/pull/1`,
      ])
        expect(parsePRUrl(bad)).toBeUndefined()
    }
  })

  test("adds once, ignoring case, and discovers sessions in the background", async () => {
    const t = setup()
    const gate = deferred()
    t.sessions.gate = gate.promise
    t.sessions.found = [{ agent: "claude-code", sessionId: "s", recordedAt: 1 }]
    t.sessions.directory = "/repo"
    const [a, b] = await Promise.all([
      t.call("prs.add", { url: "https://github.com/O/R/pull/1" }),
      t.call("prs.add", { url: "https://github.com/o/r/pull/1" }),
    ])
    expect(a.prId).toBe(b.prId)
    expect(t.store.listPRs()).toHaveLength(1)
    await t.call("prs.get", { prId: a.prId })
    gate.resolve()
    await t.idle()
    expect(t.sessions.discoverCalls).toBe(1)
    expect(t.store.getPR(a.prId)).toMatchObject({ directory: "/repo", discoveredAt: 1000, sessions: [{ sessionId: "s" }] })
    expect(t.emitted.some((e) => e.event === "pr.updated")).toBe(true)
    await expect(t.call("prs.add", { url: "https://example.com" })).rejects.toMatchObject({ code: "invalid_url" })
  })

  test("discovery merges with sessions captured meanwhile; a failure is retried later", async () => {
    const t = setup()
    t.addPR("o-r-1", { discoveredAt: undefined })
    t.sessions.fail = true
    await t.call("prs.get", PR)
    await t.idle()
    expect(t.store.getPR("o-r-1")!.discoveredAt).toBeUndefined()

    t.sessions.fail = false
    const gate = deferred()
    t.sessions.gate = gate.promise
    t.sessions.found = [{ agent: "opencode", sessionId: "x", recordedAt: 1 }]
    await t.call("prs.get", PR)
    t.store.updatePR("o-r-1", (p) => ({ ...p, sessions: [{ agent: "opencode", sessionId: "x", recordedAt: 9 }] }))
    gate.resolve()
    await t.idle()
    expect(t.store.getPR("o-r-1")!.sessions).toEqual([{ agent: "opencode", sessionId: "x", recordedAt: 9 }])
  })

  test("list survives failures and a hung GitHub", async () => {
    const t = setup({ listBudgetMs: 10 })
    t.addPR()
    t.github.fail = { details: new AppError("offline", "Offline") }
    expect((await t.call("prs.list")).prs[0]).toMatchObject({ id: "o-r-1", title: null, files: null })
    t.github.fail = {}
    t.clock.advance(31_000) // after a failure it is not asked again at once
    const gate = deferred()
    t.github.gate = { details: gate.promise }
    expect((await t.call("prs.list")).prs[0].title).toBeNull()
    gate.resolve()
    await Bun.sleep(1)
    expect(t.emitted.at(-1)!.event).toBe("prs.changed")
    t.github.gate = {}
    expect((await t.call("prs.list")).prs[0]).toMatchObject({ title: "A change", author: "bot", files: 2 })
  })

  test("remove stops reviews first and announces the change", async () => {
    const t = setup()
    t.addPR()
    await t.call("prs.remove", PR)
    expect(t.serviceCalls).toEqual(['forget "o-r-1"'])
    expect(t.store.getPR("o-r-1")).toBeUndefined()
    expect(t.emitted.at(-1)!.event).toBe("prs.changed")
  })
})

test("blame: new lines as of the commit on screen, removed ones as before the pull request, under the old name", async () => {
  const t = setup()
  t.addPR()
  t.github.list = [{ ...t.github.list[0]!, path: "n.ts", previousPath: "o.ts", status: "renamed" }]
  const blame = (side: "old" | "new") => t.call("files.blame", { ...PR, path: "n.ts", side, headSha: "h1" })
  expect((await blame("new")).ranges).toMatchObject([{ sha: "h1", title: "n.ts" }])
  expect((await blame("old")).ranges).toMatchObject([{ sha: "base of b1", title: "o.ts" }])
})

describe("awaiting discovery", () => {
  test("starts a discovery that never ran and resolves once its sessions are stored", async () => {
    const t = setup()
    t.addPR("o-r-1", { discoveredAt: undefined })
    const hold = deferred()
    t.sessions.gate = hold.promise
    t.sessions.found = [{ agent: "claude-code", sessionId: "s1", recordedAt: 1 }]
    let resolved = false
    const waiting = t.awaitDiscovery("o-r-1").then(() => void (resolved = true))
    const second = t.awaitDiscovery("o-r-1")
    await new Promise((r) => setTimeout(r, 5))
    expect(resolved).toBe(false)
    hold.resolve()
    await Promise.all([waiting, second])
    expect(t.store.getPR("o-r-1")!.sessions).toHaveLength(1)
    expect(t.sessions.discoverCalls).toBe(1)
    await t.awaitDiscovery("o-r-1")
    expect(t.sessions.discoverCalls).toBe(1)
  })

  test("a discovery that fails still resolves", async () => {
    const t = setup()
    t.addPR("o-r-1", { discoveredAt: undefined })
    t.sessions.fail = true
    await t.awaitDiscovery("o-r-1")
  })
})

describe("the person's own list", () => {
  const theirs = (number: number, role: MyPR["role"] = "author"): MyPR => ({
    url: `https://github.com/o/r/pull/${number}`,
    owner: "o",
    repo: "r",
    number,
    title: `PR ${number}`,
    author: "rey",
    files: 1,
    additions: 2,
    deletions: 3,
    createdAt: number,
    role,
  })
  function own(...first: MyPR[]) {
    const t = setup()
    const host = { prs: first, complete: ["github.com"], failed: [] as string[], fail: false, asked: 0 }
    t.deps.prSearch.mine = async () => {
      host.asked++
      if (host.fail) throw new AppError("offline", "Offline")
      return { prs: host.prs, complete: host.complete, failed: host.failed }
    }
    const ids = async () => (await t.call("prs.list")).prs.map((p: any) => p.id)
    /** The list goes out at once, and what is new follows. */
    const later = async () => {
      t.clock.advance(121_000)
      await ids()
      await t.idle()
      return ids()
    }
    return { ...t, host, ids, later }
  }

  test("lists what is theirs on GitHub without asking for each one, and asks again only after a while", async () => {
    const t = own(theirs(1), theirs(2, "assigned"))
    const { prs } = await t.call("prs.list")
    expect(prs.map((p: any) => [p.id, p.role, p.title, p.files])).toEqual([
      ["o-r-2", "assigned", "PR 2", 1],
      ["o-r-1", "author", "PR 1", 1],
    ])
    expect(t.github.count("details")).toBe(0)
    await t.ids()
    expect(t.host.asked).toBe(1)
    t.host.prs = [...t.host.prs, theirs(3)]
    expect(await t.later()).toEqual(["o-r-3", "o-r-2", "o-r-1"])
  })

  test("says that it is still looking while GitHub takes its time, and announces the end, also of a failure", async () => {
    const t = own()
    t.deps.listBudgetMs = 10
    let fail = (_: unknown) => {}
    t.deps.prSearch.mine = () => new Promise((_, reject) => (fail = reject))
    const first = t.call("prs.list")
    expect(await first).toEqual({ prs: [], checking: true, theirs: "asking" })
    const news = () => t.emitted.filter((e) => e.event === "prs.changed").length
    const before = news()
    fail(new AppError("offline", "Offline"))
    await t.idle()
    expect(news()).toBe(before + 1)
    expect(await t.call("prs.list")).toEqual({ prs: [], checking: false, theirs: "failed" })
  })

  test("says why one waits for them: a review that is asked for, or being assigned, also to one of their own", async () => {
    const t = own(theirs(1), { ...theirs(2), assigned: true }, { ...theirs(3, "assigned"), assigned: true, asked: true })
    const { prs, theirs: known } = await t.call("prs.list")
    expect(prs.map((p: any) => [p.number, p.role, p.waiting])).toEqual([
      [3, "assigned", "review"],
      [2, "author", "assigned"],
      [1, "author", undefined],
    ])
    expect(known).toBe("known")
  })

  test("with a list to show, it says that GitHub is still being asked, and announces the answer", async () => {
    const t = own()
    await t.call("prs.add", { url: "https://github.com/o/r/pull/9" })
    let answer = (_: { prs: MyPR[]; complete: string[] }) => {}
    t.deps.prSearch.mine = () => new Promise((resolve) => (answer = resolve))
    expect((await t.call("prs.list")).theirs).toBe("asking")
    const news = () => t.emitted.filter((e) => e.event === "prs.changed").length
    const before = news()
    answer({ prs: [], complete: ["github.com"] })
    await t.idle()
    expect(news()).toBeGreaterThan(before)
    expect((await t.call("prs.list")).theirs).toBe("known")
  })

  test("a closed one stays closed and keeps its work until it is added again", async () => {
    const t = own(theirs(1), theirs(2))
    await t.ids()
    t.store.updateFileState("o-r-1", "a.ts", (s) => ({ ...s, reviewed: true }))
    await t.call("prs.close", PR)
    expect(t.serviceCalls.at(-1)).toContain("forget")
    expect(await t.later()).toEqual(["o-r-2"])
    expect(await t.call("prs.add", { url: theirs(1).url })).toEqual(PR)
    expect(await t.ids()).toEqual(["o-r-2", "o-r-1"])
    expect(t.store.listFileStates("o-r-1")).toHaveLength(1)
  })

  test("one put away with an approval comes back when another review is asked for, not while GitHub still lists the first", async () => {
    const asked = { ...theirs(1, "assigned"), asked: true as const }
    const t = own(asked)
    await t.ids()
    t.store.updatePR("o-r-1", (pr) => ({ ...pr, submittedReview: { event: "APPROVE", at: t.clock.now() } }))
    await t.call("prs.close", PR)
    expect(await t.later()).toEqual([])
    t.clock.advance(10 * 60_000)
    t.host.prs = [theirs(1, "assigned")]
    expect(await t.later()).toEqual([])
    t.host.prs = [asked]
    expect(await t.later()).toEqual(["o-r-1"])
    // Put away by hand this time: that was not about the approval.
    await t.call("prs.close", PR)
    t.clock.advance(10 * 60_000)
    expect(await t.later()).toEqual([])
  })

  test("a merged one leaves unless it was opened here, and nothing leaves while GitHub cannot say", async () => {
    const t = own(theirs(1), theirs(2))
    await t.ids()
    await t.call("prs.get", PR)
    await t.idle()
    t.host.fail = true
    expect(await t.later()).toEqual(["o-r-2", "o-r-1"])
    Object.assign(t.host, { fail: false, prs: [], complete: [] as string[] })
    expect(await t.later()).toEqual(["o-r-2", "o-r-1"])
    t.host.complete = ["github.com"]
    expect(await t.later()).toEqual(["o-r-1"])
  })

  test("a GitLab beside GitHub: the same names are another pull request, and one host's silence hides nothing", async () => {
    const lab = { ...theirs(1), url: "https://gitlab.com/o/r/-/merge_requests/1" }
    const t = own(theirs(1), lab)
    expect((await t.ids()).sort()).toEqual(["gitlab.com-o-r-1", "o-r-1"])
    Object.assign(t.host, { prs: [], failed: ["gitlab.com"] })
    expect(await t.later()).toEqual(["gitlab.com-o-r-1"])
    expect((await t.call("prs.list")).theirs).not.toBe("known")
    Object.assign(t.host, { failed: [], complete: ["github.com", "gitlab.com"] })
    expect(await t.later()).toEqual([])
    expect(await t.call("prs.add", { url: `${lab.url}/diffs` })).toEqual({ prId: "gitlab.com-o-r-1" })
  })

  test("one that was merged or closed is marked, so that no list shows it, until GitHub lists it as open", async () => {
    const t = own()
    const ended = async () => (await t.call("prs.list")).prs.map((p: any) => [p.id, p.ended ?? false])
    await t.call("prs.add", { url: theirs(1).url })
    await t.idle()
    expect(await ended()).toEqual([["o-r-1", false]])
    for (const state of ["MERGED", "CLOSED"]) {
      t.github.info = { ...t.github.info, state }
      await t.call("prs.refresh", PR)
      expect(await ended()).toEqual([["o-r-1", true]])
    }
    t.host.prs = [theirs(1)]
    await t.later()
    expect(await ended()).toEqual([["o-r-1", false]])
  })
})
