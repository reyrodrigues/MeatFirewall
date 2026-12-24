/** The GitLab client against stand-ins. Nothing here reaches a real GitLab. */
import { beforeEach, describe, expect, test } from "bun:test"
import { AppError, parseMRUrl, type PRRecord } from "@meatfirewall/shared"
import type { ToolRunner } from "../../src/ports.ts"
import { classifyGlab, createGitLab, defuseQuickActions, parseAuthStatus } from "../../src/gitlab/index.ts"

const HEAD = "a".repeat(40)
const BASE = "b".repeat(40)
const PR = {
  ...parseMRUrl("https://gitlab.com/group/sub/app/-/merge_requests/7")!,
  agent: "claude-code",
  sessions: [],
  createdAt: 0,
  updatedAt: 0,
} as unknown as PRRecord
const OWN = { ...PR, ...parseMRUrl("https://git.corp.example/team/app/-/merge_requests/3")! }
const AT = "projects/group%2Fsub%2Fapp/merge_requests/7"

interface Call {
  method: string
  endpoint: string
  host: string
  input?: any
}
type Answer = unknown | ((c: Call) => unknown)
let calls: Call[] = []
let routes: Record<string, Answer> = {}
let auth = "gitlab.com\n  ✓ Logged in to gitlab.com as sam (config)\n"
const fail = (stderr: string) => () => {
  throw new AppError("github", "glab failed", { exitCode: 1, stderr })
}

const tools = {
  resolve: async () => "glab",
  reset() {},
  async run(tool: string, args: string[], opts?: { input?: string }) {
    expect(tool).toBe("glab")
    if (args[0] === "auth") return { stdout: "", stderr: auth }
    expect(args.slice(0, 2)).toEqual(["api", "--hostname"])
    const rest = args.slice(3)
    const endpoint = rest.find((a, i) => !a.startsWith("-") && !["--method", "-H", "--input"].includes(rest[i - 1] ?? ""))!
    const call: Call = {
      host: args[2]!,
      method: rest[rest.indexOf("--method") + 1]!,
      endpoint,
      input: opts?.input ? JSON.parse(opts.input) : undefined,
    }
    if (opts?.input) expect(rest).toContain("Content-Type: application/json")
    calls.push(call)
    const found = routes[`${call.method} ${endpoint}`] ?? routes[`${call.method} ${endpoint.split("?")[0]}`]
    if (found === undefined) return fail("glab: 404 Not Found (HTTP 404)")()
    const value = typeof found === "function" ? found(call) : found
    return { stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" }
  },
} as unknown as ToolRunner

const MR = {
  title: "T",
  description: "D",
  state: "opened",
  source_branch: "f",
  target_branch: "main",
  sha: HEAD,
  diff_refs: { base_sha: BASE, head_sha: HEAD },
  author: { username: "ann" },
  changes_count: "2",
  prepared_at: "2026-01-01",
}
const file = (path: string, over = {}) => ({
  old_path: path,
  new_path: path,
  diff: "@@ -1 +1 @@\n-a\n+b\n",
  new_file: false,
  renamed_file: false,
  deleted_file: false,
  ...over,
})
const client = () => {
  const saved = new Map<string, { at: number; data: any }>()
  return createGitLab({
    tools,
    clock: { now: () => 1_000_000 },
    cache: {
      getCache: (p: string, k: string) => saved.get(p + k),
      putCache: (p: string, k: string, data: unknown) => void saved.set(p + k, { at: 1_000_000, data }),
    } as never,
  })
}
const thrown = async (p: Promise<unknown>): Promise<AppError> =>
  p.then(
    () => {
      throw new Error("did not throw")
    },
    (e) => e,
  )
const writes = () => calls.filter((c) => c.method !== "GET" && c.endpoint !== "graphql")

beforeEach(() => {
  calls = []
  auth = "gitlab.com\n  ✓ Logged in to gitlab.com as sam (config)\n"
  routes = {
    [`GET ${AT}`]: MR,
    "POST graphql": {
      data: {
        project: {
          mergeRequest: {
            diffStatsSummary: { additions: 5, deletions: 4 },
            diffStats: [
              { path: "a.ts", additions: 3, deletions: 2 },
              { path: "n.ts", additions: 2, deletions: 2 },
            ],
          },
        },
      },
    },
    [`GET ${AT}/diffs`]: [file("a.ts"), file("n.ts", { old_path: "o.ts", renamed_file: true })],
    [`GET ${AT}/raw_diffs`]:
      "diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/o.ts b/n.ts\nsimilarity index 90%\nrename from o.ts\nrename to n.ts\n--- a/o.ts\n+++ b/n.ts\n@@ -1 +1 @@\n-a\n+b\n",
  }
})

describe("addresses", () => {
  test("only merge requests, spelled one way", () => {
    expect(PR).toMatchObject({ id: "gitlab.com-group-sub-app-7", owner: "group/sub", repo: "app", number: 7 })
    expect(parseMRUrl(" https://GitLab.com/g/p/-/merge_requests/12/diffs?x=1 ")!.url).toBe("https://gitlab.com/g/p/-/merge_requests/12")
    for (const bad of [
      "https://github.com/g/p/-/merge_requests/1",
      "http://gitlab.com/g/p/-/merge_requests/1",
      "https://gitlab.com/g/../p/-/merge_requests/1",
      "https://gitlab.com/g/%2e%2e/-/merge_requests/1",
      "https://a@gitlab.com/g/p/-/merge_requests/1",
      "https://gitlab.com:8443/g/p/-/merge_requests/1",
      "https://gitlab.com/-x/p/-/merge_requests/1",
      "https://localhost/g/p/-/merge_requests/1",
      "https://gitlab.com/g/p/-/issues/1",
    ])
      expect(parseMRUrl(bad)).toBeUndefined()
  })
})

describe("reading", () => {
  test("details, files, diffs", async () => {
    const gl = client()
    expect((await gl.details(PR)).data).toEqual({
      title: "T",
      body: "D",
      state: "OPEN",
      headRef: "f",
      baseRef: "main",
      headSha: HEAD,
      baseSha: BASE,
      author: "ann",
      additions: 5,
      deletions: 4,
      changedFiles: 2,
    })
    expect((await gl.files(PR)).data).toMatchObject([
      { path: "a.ts", status: "modified", additions: 3 },
      { path: "n.ts", previousPath: "o.ts", status: "renamed" },
    ])
    const d = await gl.diffs(PR)
    expect(Object.keys(d.data)).toEqual(["a.ts", "n.ts"])
    expect(d.fromPatches).toBeUndefined()
  })

  test("commits come oldest first, with their whole message", async () => {
    routes[`GET ${AT}/commits`] = [
      { id: "2", message: "second\n\nbody" },
      { id: "1", message: "first" },
    ]
    expect(await client().commits(PR)).toEqual([
      { sha: "1", message: "first" },
      { sha: "2", message: "second\n\nbody" },
    ])
  })

  test("without the whole diff the files' own are used, and what is missing is named", async () => {
    routes[`GET ${AT}/raw_diffs`] = fail("glab: 404 Not Found (HTTP 404)")
    routes[`GET ${AT}/diffs`] = [file("a.ts"), file("n.ts", { diff: "" })]
    expect(await client().diffs(PR)).toMatchObject({ fromPatches: true, missing: ["n.ts"] })
  })

  test("an incomplete file list is refused, and so is one still being prepared", async () => {
    routes[`GET ${AT}`] = { ...MR, changes_count: "1000+" }
    expect((await thrown(client().files(PR))).details?.reason).toBe("files_incomplete")
    routes[`GET ${AT}`] = { ...MR, changes_count: null, prepared_at: null }
    expect((await thrown(client().details(PR))).code).toBe("conflict")
  })

  test("a file: its path is escaped, a missing one is undefined, a path outside is refused", async () => {
    routes[`GET projects/group%2Fsub%2Fapp/repository/files/src%2Fa%20b.ts/raw?ref=${HEAD}`] = "text\n"
    const gl = client()
    expect(await gl.readFileAt(PR, HEAD, "src/a b.ts")).toBe("text\n")
    expect(await gl.readFileAt(PR, HEAD, "gone.ts")).toBeUndefined()
    expect((await thrown(gl.readFileAt(PR, HEAD, "../x"))).code).toBe("invalid_input")
    expect((await thrown(gl.readFileAt(PR, "main", "a.ts"))).code).toBe("invalid_input")
  })
})

test("blame: whole parts of the file, numbered, and nothing for a file that is not there", async () => {
  const c = (id: string, message: string) => ({ id, message, author_name: "Ann", authored_date: "2026-01-02T00:00:00Z" })
  routes[`GET projects/group%2Fsub%2Fapp/repository/files/src%2Fa.ts/blame?ref=${HEAD}`] = [
    { commit: c("c1", "one\n\nbody"), lines: ["a", "b"] },
    { commit: c("c2", "two"), lines: ["c"] },
  ]
  const gl = client()
  expect(await gl.blame(PR, HEAD, "src/a.ts")).toEqual([
    {
      start: 1,
      end: 2,
      sha: "c1",
      url: "https://gitlab.com/group/sub/app/-/commit/c1",
      title: "one",
      author: "Ann",
      at: Date.UTC(2026, 0, 2),
    },
    {
      start: 3,
      end: 3,
      sha: "c2",
      url: "https://gitlab.com/group/sub/app/-/commit/c2",
      title: "two",
      author: "Ann",
      at: Date.UTC(2026, 0, 2),
    },
  ])
  expect(await gl.blame(PR, HEAD, "gone.ts")).toEqual([])
  expect((await thrown(gl.blame(PR, HEAD, "../x"))).code).toBe("invalid_input")
  expect(await gl.mergeBase(PR, BASE, HEAD)).toBe(BASE)
})

describe("hosts", () => {
  test("a server glab does not know is never contacted", async () => {
    const e = await thrown(client().details(OWN))
    expect(e.code).toBe("gh_unauthenticated")
    expect(e.message).toContain("glab auth login --hostname git.corp.example")
    expect(calls).toEqual([])
  })
  test("one it knows is", async () => {
    auth += "git.corp.example\n  ✓ Logged in to git.corp.example as rey (config)\n"
    routes["GET projects/team%2Fapp/merge_requests/3"] = MR
    const gl = client()
    expect((await gl.details(OWN)).data.title).toBe("T")
    expect(calls.every((c) => c.host === "git.corp.example")).toBe(true)
    expect(await gl.viewer({ pr: OWN })).toBe("rey")
  })
  test("the sign-in list", () => {
    expect(
      parseAuthStatus(
        "gitlab.com\n  x gitlab.com: API call failed\ngit.corp.example\n  ✓ Logged in to git.corp.example as rey (/x)\n  ✓ Token found: ****\n",
      ),
    ).toEqual([
      { host: "gitlab.com", login: null },
      { host: "git.corp.example", login: "rey" },
    ])
  })
})

test("errors glab prints", () => {
  const of = (stderr: string) => classifyGlab(new AppError("github", "x", { exitCode: 1, stderr }))
  expect(of("ERROR\n  Unauthenticated.").code).toBe("gh_unauthenticated")
  expect(of("glab: 401 Unauthorized (HTTP 401)").code).toBe("gh_unauthenticated")
  expect(of("glab: 404 Project Not Found (HTTP 404)").code).toBe("not_found")
  expect(of("glab: HTTP 429").details?.rateLimited).toBe(true)
  expect(of("glab: HTTP 502").code).toBe("network")
  expect(of('ERROR\n Get "https://gitlab.com/x": dial tcp: lookup gitlab.com: no such host').code).toBe("offline")
  expect(of("glab: map[message:map[body:[can't be blank]]]+").message).toContain("can't be blank")
})

describe("writing", () => {
  const review = (event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT", body = "Fine") => ({ event, body, commitSha: HEAD })

  test("text from elsewhere cannot run GitLab's commands", async () => {
    expect(defuseQuickActions("ok\n/merge\n  /close now\n/usr/bin is a path\na /merge b")).toBe(
      "ok\n\\/merge\n  \\/close now\n/usr/bin is a path\na /merge b",
    )
    routes[`POST ${AT}/notes`] = {}
    await client().submitReview(PR, review("COMMENT", "Look:\n/merge"))
    expect(writes().map((c) => c.input)).toEqual([{ body: "Look:\n\\/merge" }])
  })

  test("approves the commit that was reviewed, then comments", async () => {
    routes[`POST ${AT}/approve`] = {}
    routes[`POST ${AT}/notes`] = {}
    await client().submitReview(PR, review("APPROVE"))
    expect(writes().map((c) => [c.endpoint, c.input])).toEqual([
      [`${AT}/approve`, { sha: HEAD }],
      [`${AT}/notes`, { body: "Fine" }],
    ])
  })

  test("nothing is published when the merge request moved or GitLab refuses the approval", async () => {
    routes[`POST ${AT}/notes`] = {}
    routes[`POST ${AT}/approve`] = fail("glab: 409 SHA does not match HEAD (HTTP 409)")
    expect((await thrown(client().submitReview(PR, review("APPROVE")))).code).toBe("head_moved")
    routes[`POST ${AT}/approve`] = fail("glab: 401 Unauthorized (HTTP 401)")
    routes[`GET ${AT}/approvals`] = { user_has_approved: false }
    expect((await thrown(client().submitReview(PR, review("APPROVE")))).message).toContain("Nothing was published")
    expect(writes().some((c) => c.endpoint.endsWith("/notes"))).toBe(false)
    routes[`GET ${AT}/approvals`] = { user_has_approved: true }
    await client().submitReview(PR, review("APPROVE"))
    expect(writes().at(-1)!.endpoint).toBe(`${AT}/notes`)
  })

  test("a change request GitLab ignored is said", async () => {
    routes[`POST ${AT}/notes`] = {}
    routes[`GET ${AT}/reviewers`] = [{ user: { username: "sam" }, state: "requested_changes" }]
    routes["GET user"] = { username: "sam" }
    expect(await client().submitReview(PR, review("REQUEST_CHANGES", "No"))).toEqual({})
    expect(writes()[0]!.input.body).toBe("No\n\n/submit_review requested_changes")
    routes[`GET ${AT}/reviewers`] = []
    expect((await client().submitReview(PR, review("REQUEST_CHANGES", "No")))?.notice).toContain("did not record it")
  })

  test("a write is tried once, and one that may have worked says so", async () => {
    routes[`POST ${AT}/notes`] = fail("glab: HTTP 502")
    const e = await thrown(client().submitReview(PR, review("COMMENT")))
    expect(e.details?.maybeApplied).toBe(true)
    expect(writes()).toHaveLength(1)
  })

  test("comments are threads, which are resolved instead of hidden", async () => {
    const note = { id: 5, author: { username: "sam" }, body: "x", system: false }
    routes[`POST ${AT}/discussions`] = { id: "abc", notes: [note] }
    routes[`GET ${AT}/discussions`] = [{ id: "abc", notes: [note, { ...note, id: 6, system: true }] }]
    routes[`PUT ${AT}/notes/5`] = { ...note, body: "y" }
    routes[`PUT ${AT}/discussions/abc`] = {}
    const gl = client()
    expect(await gl.createComment(PR, "x")).toMatchObject({ id: 5, nodeId: "abc", author: "sam" })
    expect(await gl.comments(PR)).toHaveLength(1)
    expect((await gl.updateComment(PR, 5, "y")).body).toBe("y")
    await gl.minimizeComment(PR, "abc")
    expect(writes().at(-1)).toMatchObject({ method: "PUT", input: { resolved: true } })
  })

  test("threads: where they are, whether they are settled or about older code", async () => {
    const note = (id: number, over = {}) => ({ id, author: { username: "ann" }, body: `n${id}`, system: false, created_at: "t", ...over })
    const at = (over = {}) => ({
      position_type: "text",
      head_sha: HEAD,
      old_path: "o.ts",
      new_path: "n.ts",
      old_line: null,
      new_line: null,
      ...over,
    })
    routes[`GET ${AT}/discussions`] = [
      {
        id: "a",
        notes: [
          note(1, { position: at({ new_line: 4, old_line: 3 }), resolvable: true, resolved: true }),
          note(2, { resolvable: true, resolved: true }),
        ],
      },
      { id: "b", notes: [note(3, { position: at({ old_line: 8, head_sha: BASE }), resolvable: true, resolved: false })] },
      { id: "c", notes: [note(4, { position: at({ position_type: "file" }) })] },
      { id: "d", notes: [note(5)] },
      { id: "e", notes: [note(6, { system: true })] },
    ]
    const { data } = await client().threads(PR)
    expect(data.map((t) => [t.id, t.path, t.side, t.line, t.resolved, t.outdated])).toEqual([
      ["a", "n.ts", "new", 4, true, false],
      ["b", "n.ts", "old", 8, false, true],
      ["c", "n.ts", "new", null, false, false],
      ["d", null, "new", null, false, false],
    ])
    expect(data[0]!.comments).toEqual([
      { author: "ann", body: "n1", url: `${PR.url}#note_1`, at: "t" },
      { author: "ann", body: "n2", url: `${PR.url}#note_2`, at: "t" },
    ])
  })
})
