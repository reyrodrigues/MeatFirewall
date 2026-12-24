import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { AppError } from "@meatfirewall/shared"
import { createGitHub } from "../../src/github/index.ts"
import type { PRKey, ToolRunner } from "../../src/ports.ts"
import { fakeGh, type Rule } from "./fake-gh.ts"

// Every fake `gh` call starts a process; a busy machine can need more than 5 s for a few of them.
setDefaultTimeout(30_000)

const fixture = (name: string) => readFileSync(join(import.meta.dir, "../../../../fixtures/1B", name), "utf8")
const PR: PRKey = { id: "octo-repo-7", url: "https://github.com/octo/repo/pull/7", owner: "octo", repo: "repo", number: 7 }
const HEAD = "1".repeat(40)
const HEAD2 = "3".repeat(40)

const pull = (over: Record<string, unknown> = {}) => JSON.stringify({ ...JSON.parse(fixture("pull.json")), ...over })
const at = (sha: string) => ({ head: { ref: "feature", sha } })
const file = (i: number, over: Record<string, unknown> = {}) => ({
  filename: `f${i}.ts`,
  status: "modified",
  additions: 1,
  deletions: 1,
  patch: "@@ -1 +1 @@\n-a\n+b",
  ...over,
})
const page = (from: number, n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => file(from + i)))
const PULL = "--method GET repos/octo/repo/pulls/7"
const DIFF = "Accept: application/vnd.github.v3.diff"
const FILES = "pulls/7/files?per_page=100&page="
const DIFF_TEXT = "diff --git a/f0.ts b/f0.ts\nindex 1..2 100644\n--- a/f0.ts\n+++ b/f0.ts\n@@ -1 +1 @@\n-a\n+b\n"
const http = (status: number, message: string): Partial<Rule> => ({
  code: 1,
  stdout: JSON.stringify({ message }),
  stderr: `gh: ${message} (HTTP ${status})\n`,
})
const offline: Partial<Rule> = {
  code: 1,
  stderr: "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com\n",
}

function setup() {
  const fake = fakeGh()
  const rows = new Map<string, { at: number; data: unknown }>()
  const time = { now: 1_000_000 }
  const clock = { now: () => time.now }
  const cache = {
    getCache: <T>(id: string, kind: string) => rows.get(`${id}/${kind}`) as { at: number; data: T } | undefined,
    putCache: (id: string, kind: string, data: unknown) =>
      void rows.set(`${id}/${kind}`, { at: time.now, data: JSON.parse(JSON.stringify(data)) }),
  }
  return { ...fake, rows, time, github: createGitHub({ tools: fake.tools, cache, clock }) }
}
const noCache = { getCache: () => undefined, putCache: () => {} }
const code = (p: Promise<unknown>) =>
  p.then(
    () => "resolved",
    (e: AppError) => e.code,
  )
const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure")
    },
    (e: AppError) => e,
  )

describe("details", () => {
  test("maps the pull request, passes the host, and caches for 60 s", async () => {
    const s = setup()
    s.rules({ match: PULL, stdout: pull() })
    const first = await s.github.details(PR)
    expect(first).toEqual({
      stale: false,
      data: {
        title: "Example change",
        body: "",
        state: "MERGED",
        headRef: "feature",
        baseRef: "main",
        headSha: HEAD,
        baseSha: "2".repeat(40),
        author: "octo-author",
        additions: 4,
        deletions: 0,
        changedFiles: 1,
      },
    })
    expect(s.calls()[0]!.args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"])
    s.time.now += 59_000
    await s.github.details(PR)
    expect(s.calls()).toHaveLength(1)
    s.time.now += 2_000
    await s.github.details(PR)
    await s.github.details(PR, { force: true })
    expect(s.calls()).toHaveLength(3)
  })

  test("shares requests in flight", async () => {
    const s = setup()
    s.rules({ match: PULL, stdout: pull(), sleepMs: 100 })
    await Promise.all([s.github.details(PR), s.github.details(PR), s.github.details(PR)])
    expect(s.calls()).toHaveLength(1)
    s.reset()
    await Promise.all([s.github.details(PR, { force: true }), s.github.details(PR)])
    expect(s.calls()).toHaveLength(1)
  })

  test("serves the cache as stale when GitHub cannot be reached", async () => {
    const s = setup()
    s.rules({ match: PULL, stdout: pull() })
    await s.github.details(PR)
    const transient: Partial<Rule>[] = [
      offline,
      http(502, "Bad Gateway"),
      http(403, "API rate limit exceeded for user ID 1."),
      { code: 1, stderr: 'Get "https://api.github.com/x": dial tcp 1.2.3.4:443: i/o timeout\n' },
    ]
    for (const rule of transient) {
      s.rules({ match: PULL, ...rule })
      const got = await s.github.details(PR, { force: true })
      expect(got.stale).toBe(true)
      expect(got.data.headSha).toBe(HEAD)
      expect(["offline", "network", "github"]).toContain(got.cause!.code)
    }
  })

  test("does not hide auth or not-found errors behind the cache", async () => {
    const s = setup()
    s.rules({ match: PULL, stdout: pull() })
    await s.github.details(PR)
    s.time.now += 120_000
    const cases: [Partial<Rule>, string][] = [
      [{ code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login\n" }, "gh_unauthenticated"],
      [http(401, "Bad credentials"), "gh_unauthenticated"],
      [http(404, "Not Found"), "not_found"],
      [http(403, "Resource protected by organization SAML enforcement."), "github"],
      [{ stdout: "<html>" }, "github"],
    ]
    for (const [rule, expected] of cases) {
      s.rules({ match: PULL, ...rule })
      expect(await code(s.github.details(PR))).toBe(expected)
    }
  })

  test("offline without a cache is an error, and a missing gh is tool_missing", async () => {
    const s = setup()
    s.rules({ match: PULL, ...offline })
    expect(await code(s.github.details(PR))).toBe("offline")
    const tools: ToolRunner = {
      resolve: s.tools.resolve,
      reset: s.tools.reset,
      run: async () => {
        throw new AppError("tool_missing", "gh was not found")
      },
    }
    expect(await code(createGitHub({ tools, cache: noCache, clock: { now: () => 0 } }).details(PR))).toBe("tool_missing")
  })

  test("throws a reachability code, not a generic github error", async () => {
    const s = setup()
    const cases: [Partial<Rule>, string][] = [
      [http(502, "Bad Gateway"), "network"],
      [{ code: 1, stderr: 'Get "https://api.github.com/x": something gh has never said before\n' }, "network"],
      [offline, "offline"],
    ]
    for (const [rule, expected] of cases) {
      s.rules({ match: PULL, ...rule })
      expect(await code(s.github.details(PR))).toBe(expected)
    }
  })

  test("treats a cache row of the wrong shape as a miss", async () => {
    const s = setup()
    s.rows.set(`${PR.id}/details`, { at: s.time.now, data: { title: "an old shape without commit ids" } })
    s.rules({ match: PULL, stdout: pull() })
    expect((await s.github.details(PR)).data.headSha).toBe(HEAD)
  })

  test("refuses a key that would change the API path", async () => {
    const s = setup()
    for (const bad of [
      { ...PR, owner: ".." },
      { ...PR, repo: ".." },
      { ...PR, repo: "a/b" },
      { ...PR, repo: "a?b" },
      { ...PR, number: 1.5 },
      { ...PR, owner: "{owner}" },
    ])
      expect(await code((async () => s.github.details(bad))())).toBe("invalid_input")
    expect(s.calls()).toHaveLength(0)
  })
})

describe("files", () => {
  test("reads every page beyond 100 files", async () => {
    const s = setup()
    s.rules(
      { match: `${FILES}1`, stdout: page(0, 100) },
      { match: `${FILES}2`, stdout: page(100, 100) },
      { match: `${FILES}3`, stdout: page(200, 5) },
      { match: PULL, stdout: pull({ changed_files: 205 }) },
    )
    const { data } = await s.github.files(PR)
    expect(data).toHaveLength(205)
    expect(data[204]).toEqual({
      path: "f204.ts",
      previousPath: undefined,
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-a\n+b",
    })
  })

  test("says so when GitHub caps the list at 3000", async () => {
    const s = setup()
    // Every page answers 100 files, so the client has to stop at the 30th by itself.
    s.rules({ match: FILES, stdout: page(0, 100) }, { match: PULL, stdout: pull({ changed_files: 3500 }) })
    const err = await failure(s.github.files(PR))
    expect(err.code).toBe("github")
    expect(err.details).toMatchObject({ reason: "files_capped", listed: 3000, total: 3500 })
    expect(s.rows.has(`${PR.id}/files`)).toBe(false)
  }, 60_000)

  test("never returns a short list", async () => {
    const s = setup()
    s.rules({ match: FILES, stdout: page(0, 2) }, { match: PULL, stdout: pull({ changed_files: 3 }) })
    expect((await failure(s.github.files(PR))).details).toMatchObject({ reason: "files_incomplete" })
  })

  test("drops the cached list when the head commit moves", async () => {
    const s = setup()
    s.rules({ match: FILES, stdout: page(0, 1) }, { match: PULL, stdout: pull(at(HEAD)) })
    await s.github.files(PR)
    s.rules({ match: FILES, stdout: page(5, 1) }, { match: PULL, stdout: pull(at(HEAD2)) })
    await s.github.details(PR, { force: true })
    expect((await s.github.files(PR)).data[0]!.path).toBe("f5.ts")
  })

  test("reads again when the PR moves during the read, and gives up if it keeps moving", async () => {
    const s = setup()
    s.rules(
      { match: FILES, stdout: page(0, 1) },
      { match: PULL, stdout: pull(at(HEAD)), times: 1 },
      { match: PULL, stdout: pull(at(HEAD2)) },
    )
    expect((await s.github.files(PR)).data).toHaveLength(1)
    expect((s.rows.get(`${PR.id}/files`)!.data as { head: string }).head).toBe(HEAD2)

    const t = setup()
    t.rules(
      { match: FILES, stdout: page(0, 1) },
      { match: PULL, stdout: pull(at("a".repeat(40))), times: 1 },
      { match: PULL, stdout: pull(at("b".repeat(40))), times: 1 },
      { match: PULL, stdout: pull(at("c".repeat(40))), times: 1 },
      { match: PULL, stdout: pull(at("d".repeat(40))) },
    )
    expect(await code(t.github.files(PR))).toBe("conflict")
  })

  test("serves cached files as stale when offline", async () => {
    const s = setup()
    s.rules({ match: FILES, stdout: page(0, 1) }, { match: PULL, stdout: pull() })
    await s.github.files(PR)
    s.time.now += 120_000
    s.rules({ match: "api", ...offline })
    expect(await s.github.files(PR)).toMatchObject({ stale: true, data: [{ path: "f0.ts" }], cause: { code: "offline" } })
    // With no cached details either, the cached files are still served.
    s.rows.delete(`${PR.id}/details`)
    expect(await s.github.files(PR)).toMatchObject({ stale: true, cause: { code: "offline" } })
    expect(await s.github.files(PR, { force: true })).toMatchObject({ stale: true })
  })
})

describe("diffs", () => {
  test("splits the diff GitHub returns", async () => {
    const s = setup()
    s.rules({ match: DIFF, stdout: DIFF_TEXT }, { match: PULL, stdout: pull() })
    const got = await s.github.diffs(PR)
    expect(got).toEqual({ stale: false, data: { "f0.ts": DIFF_TEXT } })
  })

  test("falls back to per-file patches on HTTP 406 and names the files without one", async () => {
    const s = setup()
    const list = [
      file(0),
      file(1, { status: "added", patch: "@@ -0,0 +1 @@\n+x" }),
      file(2, { patch: undefined }),
      file(3, { status: "renamed", previous_filename: "old.ts", additions: 0, deletions: 0, patch: undefined }),
    ]
    s.rules(
      { match: DIFF, ...http(406, "Sorry, the diff exceeded the maximum number of files (300)."), stdout: fixture("too-large-406.json") },
      { match: FILES, stdout: JSON.stringify(list) },
      { match: PULL, stdout: pull({ changed_files: 4 }) },
    )
    const got = await s.github.diffs(PR)
    expect(got.fromPatches).toBe(true)
    expect(got.missing).toEqual(["f2.ts"])
    expect(Object.keys(got.data)).toEqual(["f0.ts", "f1.ts"])
    expect(got.data["f1.ts"]).toBe("diff --git a/f1.ts b/f1.ts\n--- /dev/null\n+++ b/f1.ts\n@@ -0,0 +1 @@\n+x")
    s.reset()
    expect((await s.github.diffs(PR)).missing).toEqual(["f2.ts"])
    expect(s.calls()).toHaveLength(0)
  })

  test("serves a cached diff as stale when offline, but reports not found", async () => {
    const s = setup()
    s.rules({ match: DIFF, stdout: DIFF_TEXT }, { match: PULL, stdout: pull() })
    await s.github.diffs(PR)
    s.time.now += 120_000
    s.rules({ match: "api", ...offline })
    expect(await s.github.diffs(PR)).toMatchObject({ stale: true, data: { "f0.ts": DIFF_TEXT }, cause: { code: "offline" } })
    s.rules({ match: "api", ...http(404, "Not Found") })
    expect(await code(s.github.diffs(PR))).toBe("not_found")
  })
})

describe("other reads", () => {
  test("viewer, headSha and comments", async () => {
    const s = setup()
    const comment = (id: number) => ({
      id,
      node_id: `IC_${id}`,
      user: { login: "octo" },
      body: "hi",
      html_url: "u",
      created_at: "c",
      updated_at: "u",
    })
    s.rules(
      { match: "GET user", stdout: '{"login":"octo"}' },
      { match: "comments?per_page=100&page=1", stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => comment(i + 1))) },
      { match: "comments?per_page=100&page=2", stdout: JSON.stringify([comment(101)]) },
      { match: PULL, stdout: pull() },
    )
    expect(await s.github.viewer()).toBe("octo")
    expect(await s.github.viewer()).toBe("octo")
    expect(s.calls()).toHaveLength(1)
    expect(await s.github.headSha(PR)).toBe(HEAD)
    await s.github.headSha(PR)
    expect(s.calls()).toHaveLength(3)
    const comments = await s.github.comments(PR)
    expect(comments).toHaveLength(101)
    expect(comments[100]).toEqual({ id: 101, nodeId: "IC_101", author: "octo", body: "hi", url: "u", createdAt: "c", updatedAt: "u" })
  })

  test("threads: on lines, on files and on the whole, without drafts, read again after posting", async () => {
    const s = setup()
    const page = (what: string, nodes: unknown[], next?: string) =>
      JSON.stringify({
        data: { repository: { pullRequest: { [what]: { pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null }, nodes } } } },
      })
    const said = (body: string, state = "SUBMITTED") => ({
      author: { login: "ann" },
      body,
      url: `u/${body}`,
      state,
      createdAt: "2026-01-02",
    })
    const thread = (id: string, over: object, ...comments: unknown[]) => ({
      id,
      isResolved: false,
      isOutdated: false,
      path: "a.ts",
      line: 3,
      originalLine: 2,
      diffSide: "RIGHT",
      subjectType: "LINE",
      comments: { nodes: comments },
      ...over,
    })
    s.rules(
      {
        match: '"after":"p2"',
        stdout: page("reviewThreads", [thread("T3", { subjectType: "FILE", line: null, originalLine: null }, said("file"))]),
      },
      {
        match: "reviewThreads(",
        stdout: page(
          "reviewThreads",
          [
            thread("T1", { isResolved: true, diffSide: "LEFT" }, said("one"), { ...said("two"), author: null }),
            thread("T2", { isOutdated: true, line: null }, said("old")),
            thread("TX", {}, said("draft", "PENDING")),
          ],
          "p2",
        ),
      },
      {
        match: "reviews(",
        stdout: page("reviews", [
          { id: "R1", ...said("all good"), submittedAt: "2026-01-03" },
          { id: "R2", ...said("", "APPROVED"), submittedAt: "2026-01-03" },
        ]),
      },
      {
        match: "issues/7/comments",
        stdout: JSON.stringify([{ id: 1, node_id: "IC", user: null, body: "general", html_url: "g", created_at: "2026-01-01" }]),
      },
      { match: "pulls/7/reviews", stdout: "{}" },
    )
    const { data } = await s.github.threads(PR)
    expect(data.map((t) => [t.id, t.path, t.side, t.line, t.resolved, t.outdated])).toEqual([
      ["T1", "a.ts", "old", 3, true, false],
      ["T2", "a.ts", "new", 2, false, true],
      ["T3", "a.ts", "new", null, false, false],
      ["IC", null, "new", null, false, false],
      ["R1", null, "new", null, false, false],
    ])
    expect(data[0]!.comments).toEqual([
      { author: "ann", body: "one", url: "u/one", at: "2026-01-02" },
      { author: "ghost", body: "two", url: "u/two", at: "2026-01-02" },
    ])
    const reads = s.calls().length
    await s.github.threads(PR)
    expect(s.calls()).toHaveLength(reads)
    await s.github.submitReview(PR, { event: "COMMENT", body: "x", commitSha: HEAD })
    await s.github.threads(PR)
    expect(s.calls()).toHaveLength(2 * reads + 1)
  })

  test("viewer is undefined when signed out", async () => {
    const s = setup()
    s.rules({ match: "GET user", code: 4, stderr: "gh auth login" })
    expect(await s.github.viewer()).toBeUndefined()
  })

  test("readFileAt decodes content, encodes the path, and ignores folders and missing files", async () => {
    const s = setup()
    s.rules(
      {
        match: "contents/dir/a%20b%23%3F.ts",
        stdout: JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from("héllo\n").toString("base64") }),
      },
      { match: "vnd.github.raw+json", stdout: "raw text" },
      { match: "contents/big?", stdout: JSON.stringify({ type: "file", encoding: "none", content: "" }) },
      { match: "contents/dir?", stdout: "[]" },
      { match: "contents/gone?", ...http(404, "Not Found") },
      { match: "contents/private?", ...http(401, "Bad credentials") },
    )
    expect(await s.github.readFileAt(PR, HEAD, "dir/a b#?.ts")).toBe("héllo\n")
    expect(await s.github.readFileAt(PR, HEAD, "big")).toBe("raw text")
    expect(await s.github.readFileAt(PR, HEAD, "dir")).toBeUndefined()
    expect(await s.github.readFileAt(PR, HEAD, "gone")).toBeUndefined()
    expect(await code(s.github.readFileAt(PR, HEAD, "private"))).toBe("gh_unauthenticated")
    for (const bad of ["../x", "/etc/passwd", "a//b", "a/./b", ""])
      expect(await code(s.github.readFileAt(PR, HEAD, bad))).toBe("invalid_input")
    expect(await code(s.github.readFileAt(PR, "main", "a"))).toBe("invalid_input")
  })
})

describe("writes", () => {
  const reply = JSON.stringify({
    id: 9,
    node_id: "IC_9",
    user: { login: "octo" },
    body: "b",
    html_url: "u",
    created_at: "c",
    updated_at: "u",
  })

  test("comments send the body through stdin, never through a shell", async () => {
    const s = setup()
    // Harmless canary: it would only create a file if anything expanded the body.
    const canary = join(s.dir, "expanded")
    const body = `line one\n\`touch ${canary}\` $(touch ${canary}) ; ` + "x".repeat(65_000)
    s.rules({ match: "issues/7/comments --input -", stdout: reply }, { match: "PATCH repos/octo/repo/issues/comments/9", stdout: reply })
    expect((await s.github.createComment(PR, body)).id).toBe(9)
    await s.github.updateComment(PR, 9, body)
    const [create, update] = s.calls()
    expect(create!.args).toEqual([
      "api",
      "--hostname",
      "github.com",
      "--method",
      "POST",
      "repos/octo/repo/issues/7/comments",
      "--input",
      "-",
    ])
    expect(JSON.parse(create!.stdin)).toEqual({ body })
    expect(update!.args).toContain("PATCH")
    expect(JSON.parse(update!.stdin)).toEqual({ body })
    expect(existsSync(canary)).toBe(false)
    expect(await code(s.github.updateComment(PR, -1, "x"))).toBe("invalid_input")
  })

  test("minimizes through GraphQL", async () => {
    const s = setup()
    s.rules({ match: "graphql", stdout: '{"data":{"minimizeComment":{"minimizedComment":{"isMinimized":true}}}}' })
    await s.github.minimizeComment(PR, "IC_kwDO-ab=")
    const [call] = s.calls()
    expect(call!.args).toEqual(["api", "--hostname", "github.com", "graphql", "--input", "-"])
    expect(JSON.parse(call!.stdin)).toMatchObject({ variables: { id: "IC_kwDO-ab=" } })
    expect(await code(s.github.minimizeComment(PR, 'x") {'))).toBe("invalid_input")
  })

  test("submits a review against the reviewed commit", async () => {
    const s = setup()
    s.rules({ match: "POST repos/octo/repo/pulls/7/reviews", stdout: '{"id":1}' })
    await s.github.submitReview(PR, { event: "REQUEST_CHANGES", body: "please", commitSha: HEAD })
    await s.github.submitReview(PR, { event: "APPROVE", body: "  ", commitSha: HEAD })
    expect(s.calls().map((c) => JSON.parse(c.stdin))).toEqual([
      { event: "REQUEST_CHANGES", commit_id: HEAD, body: "please" },
      { event: "APPROVE", commit_id: HEAD },
    ])
    s.reset()
    await s.github.submitReview(PR, {
      event: "APPROVE",
      body: "",
      commitSha: HEAD,
      comments: [
        { path: "a.ts", side: "old", line: 2, body: "x" },
        { path: "a.ts", side: "new", line: 3, body: "y" },
      ],
    })
    expect(s.calls().map((c) => JSON.parse(c.stdin))).toEqual([
      {
        event: "APPROVE",
        commit_id: HEAD,
        comments: [
          { path: "a.ts", side: "LEFT", line: 2, body: "x" },
          { path: "a.ts", side: "RIGHT", line: 3, body: "y" },
        ],
      },
    ])
    s.reset()
    expect(await code(s.github.submitReview(PR, { event: "APPROVE", body: "", commitSha: "" }))).toBe("invalid_input")
    expect(await code(s.github.submitReview(PR, { event: "COMMENT", body: "", commitSha: HEAD }))).toBe("invalid_input")
    expect(s.calls()).toHaveLength(0)
  })

  test("a failed write is attempted once, warns that it may have worked, and hides tokens", async () => {
    const s = setup()
    const token = "ghp_" + "a1".repeat(18)
    s.rules({ match: "api", ...http(502, `Bad Gateway for token ${token}`) })
    const err = await failure(s.github.submitReview(PR, { event: "APPROVE", body: "", commitSha: HEAD }))
    expect(err.code).toBe("network")
    expect(err.details?.maybeApplied).toBe(true)
    expect(err.message).toContain("may still have been made")
    expect(JSON.stringify([err.message, err.details])).not.toContain(token)
    expect(s.calls()).toHaveLength(1)

    s.rules({ match: "api", ...http(422, "Can not approve your own pull request") })
    const refused = await failure(s.github.submitReview(PR, { event: "APPROVE", body: "", commitSha: HEAD }))
    expect(refused.details?.maybeApplied).toBeUndefined()
    expect(refused.message).toContain("Can not approve your own pull request")
  })

  test("a timed-out write is not retried", async () => {
    const s = setup()
    s.rules({ match: "api", sleepMs: 10_000 })
    const tools: ToolRunner = {
      resolve: s.tools.resolve,
      reset: s.tools.reset,
      run: (tool, args, opts) => s.tools.run(tool, args, { ...opts, timeoutMs: 1000 }),
    }
    const github = createGitHub({ tools, cache: noCache, clock: { now: () => 0 } })
    const err = await failure(github.createComment(PR, "hi"))
    expect(err.code).toBe("timeout")
    expect(err.details?.maybeApplied).toBe(true)
    expect(s.calls()).toHaveLength(1)
  })
})

describe("15: viewer", () => {
  test("lets network errors through and can be asked fresh", async () => {
    const s = setup()
    s.rules({ match: "GET user", code: 1, stderr: "error connecting to api.github.com" })
    expect(await code(s.github.viewer())).not.toBe("resolved")
    s.rules({ match: "GET user", stdout: JSON.stringify({ login: "one" }) })
    expect(await s.github.viewer()).toBe("one")
    s.rules({ match: "GET user", stdout: JSON.stringify({ login: "two" }) })
    expect(await s.github.viewer()).toBe("one")
    expect(await s.github.viewer({ force: true })).toBe("two")
  })
})

describe("blame", () => {
  const commit = (oid: string, user: string | null) => ({
    oid,
    url: `https://github.com/octo/repo/commit/${oid}`,
    messageHeadline: "Why",
    authoredDate: "2026-01-02T00:00:00Z",
    author: { name: "Ann Lee", user: user && { login: user } },
  })
  const answer = (object: unknown) => JSON.stringify({ data: { repository: { object } } })

  test("names the commit of each part, asks once per commit and file, and again after a failure", async () => {
    const s = setup()
    s.rules(
      { match: "graphql", ...http(502, "Bad gateway"), times: 1 },
      {
        match: '"path":"a.ts"',
        stdout: answer({
          blame: {
            ranges: [
              { startingLine: 1, endingLine: 4, commit: commit("c1", "ann") },
              { startingLine: 5, endingLine: 5, commit: commit("c2", null) },
            ],
          },
        }),
      },
      { match: '"path":"gone.ts"', stdout: answer({ blame: { ranges: [] } }) },
    )
    expect(await code(s.github.blame(PR, HEAD, "a.ts"))).not.toBe("resolved")
    const found = await s.github.blame(PR, HEAD, "a.ts")
    expect(found).toMatchObject([
      { start: 1, end: 4, sha: "c1", author: "ann", title: "Why" },
      { start: 5, end: 5, author: "Ann Lee" },
    ])
    const asked = s.calls().length
    await s.github.blame(PR, HEAD, "a.ts")
    expect(s.calls()).toHaveLength(asked)
    expect(await s.github.blame(PR, HEAD, "gone.ts")).toEqual([])
    expect(await code(s.github.blame(PR, "main", "a.ts"))).toBe("invalid_input")
  })

  test("the merge base is read once", async () => {
    const s = setup()
    s.rules({ match: `repos/octo/repo/compare/${HEAD2}...${HEAD}`, stdout: JSON.stringify({ merge_base_commit: { sha: "4".repeat(40) } }) })
    expect(await s.github.mergeBase(PR, HEAD2, HEAD)).toBe("4".repeat(40))
    await s.github.mergeBase(PR, HEAD2, HEAD)
    expect(s.calls()).toHaveLength(1)
  })
})
