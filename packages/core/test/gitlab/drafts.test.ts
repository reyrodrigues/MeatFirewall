/** Comments on lines on GitLab: drafts first, then all of them at once. Nothing here reaches a real GitLab. */
import { beforeEach, expect, test } from "bun:test"
import { AppError, parseMRUrl, type PRRecord } from "@meatfirewall/shared"
import { createGitLab } from "../../src/gitlab/index.ts"
import type { ToolRunner } from "../../src/ports.ts"

const [HEAD, BASE, START] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string]
const PR = parseMRUrl("https://gitlab.com/group/app/-/merge_requests/7")! as unknown as PRRecord
const AT = "projects/group%2Fapp/merge_requests/7"
const DIFF =
  "diff --git a/old.ts b/new.ts\nsimilarity index 50%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -10,3 +10,4 @@\n same\n-gone\n+one\n+two\n end\n"

interface Draft {
  id: number
  note: string
  position?: any
}
let drafts: Draft[]
let published: Draft[]
let log: string[]
let fail: Record<string, string>
let bulk: unknown

const tools = {
  async run(_tool: string, args: string[], opts?: { input?: string }) {
    if (args[0] === "auth") return { stdout: "gitlab.com\n  ✓ Logged in to gitlab.com as sam (x)\n", stderr: "" }
    const method = args[args.indexOf("--method") + 1]!
    const endpoint = args.find((a) => a.startsWith("projects/") || a === "graphql" || a === "user")!.split("?")[0]!
    const input = opts?.input ? JSON.parse(opts.input) : undefined
    const what = `${method} ${endpoint.replace(AT, "")}`
    if (method !== "GET" && endpoint !== "graphql") log.push(what)
    const broken = Object.keys(fail).find((f) => what.startsWith(f) && (f !== "POST /draft_notes" || drafts.length > 0))
    if (broken) throw new AppError("github", "glab failed", { exitCode: 1, stderr: fail[broken] })
    const say = (value: unknown) => ({ stdout: value === undefined ? "" : JSON.stringify(value), stderr: "" })
    if (what === "GET ")
      return say({
        ...{ title: "T", description: "", state: "opened", source_branch: "f", target_branch: "main", sha: HEAD, changes_count: "1" },
        diff_refs: { base_sha: BASE, start_sha: START, head_sha: HEAD },
      })
    if (what === "GET /raw_diffs") return { stdout: DIFF, stderr: "" }
    if (what === "GET /diffs")
      return say([{ old_path: "old.ts", new_path: "new.ts", diff: "", new_file: false, renamed_file: true, deleted_file: false }])
    if (what === "GET /draft_notes") return say(drafts)
    if (what === "GET user") return say({ username: "sam" })
    if (what === "GET /reviewers") return say([{ user: { username: "sam" }, state: "requested_changes" }])
    if (what === "POST /draft_notes/bulk_publish") {
      bulk = input
      published.push(...drafts.splice(0))
      return say(undefined)
    }
    if (what === "POST /draft_notes") {
      const draft = { id: 100 + drafts.length, ...input }
      drafts.push(draft)
      return say(draft)
    }
    if (what.startsWith("DELETE")) {
      drafts = drafts.filter((d) => d.id !== Number(endpoint.split("/").at(-1)))
      return say(undefined)
    }
    if (what === "POST /approve") return say({})
    if (what === "GET /approvals") return say({ user_has_approved: false })
    throw new AppError("github", "glab failed", { exitCode: 1, stderr: "glab: 404 Not Found (HTTP 404)" })
  },
} as unknown as ToolRunner

const client = () => createGitLab({ tools, clock: { now: () => 1 }, cache: { getCache: () => undefined, putCache: () => {} } as never })
const comment = (line: number, over = {}) => ({ path: "new.ts", side: "new" as const, line, body: `On ${line}`, ...over })
const review = (event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT", comments = [comment(11)], body = "Sum") =>
  client().submitReview(PR, { event, body, commitSha: HEAD, comments })
const thrown = (p: Promise<unknown>): Promise<AppError> =>
  p.then(
    () => Promise.reject(new Error("did not throw")),
    (e) => e,
  )

beforeEach(() => {
  drafts = []
  published = []
  log = []
  fail = {}
  bulk = undefined
})

test("each comment is on its line as GitLab numbers it, and all go out in one request with the text", async () => {
  await review("COMMENT", [comment(11), comment(11, { side: "old", body: "Was" }), comment(13, { startLine: 12, body: "Both\n/merge" })])
  expect(log).toEqual([...Array(4).fill("POST /draft_notes"), "POST /draft_notes/bulk_publish"])
  expect(published.map((d) => d.note)).toEqual(["On 11", "Was", "Both\n\\/merge", "Sum"])
  const [added, removed, range, text] = published.map((d) => d.position)
  const refs = { position_type: "text", base_sha: BASE, start_sha: START, head_sha: HEAD, old_path: "old.ts", new_path: "new.ts" }
  expect(added).toEqual({ ...refs, new_line: 11 })
  expect(removed).toEqual({ ...refs, old_line: 11 })
  // The last line is unchanged, so it has both of its numbers.
  expect(range).toMatchObject({
    old_line: 12,
    new_line: 13,
    line_range: { start: { type: "new", new_line: 12 }, end: { old_line: 12, new_line: 13 } },
  })
  expect(range.line_range.end.line_code).toMatch(/^[0-9a-f]{40}_12_13$/)
  expect(range.line_range.end.type).toBeUndefined()
  expect(text).toBeUndefined()
})

test("an approval comes before anything is published, and a change request is asked for with it", async () => {
  await review("APPROVE")
  expect(log.slice(-2)).toEqual(["POST /approve", "POST /draft_notes/bulk_publish"])
  expect(await review("REQUEST_CHANGES")).toEqual({})
  expect(bulk).toEqual({ reviewer_state: "requested_changes" })
})

test("the author's own comments need no text", async () => {
  await review("COMMENT", [comment(11)], "")
  expect(published).toHaveLength(1)
  expect((await thrown(review("COMMENT", [], ""))).code).toBe("invalid_input")
})

test("a review they began on GitLab is never sent along", async () => {
  drafts = [{ id: 1, note: "Mine, not ready" }]
  const e = await thrown(review("COMMENT"))
  expect(e.message).toContain("have not finished")
  expect(e.details?.notSent).toBe(true)
  expect(log).toEqual([])
  expect(drafts).toHaveLength(1)
})

test("what an attempt that failed left behind is replaced, not published twice", async () => {
  drafts = [{ id: 1, note: "On 11" }]
  await review("COMMENT")
  expect(published.map((d) => d.note)).toEqual(["On 11", "Sum"])
})

test("when a draft or the approval is refused, the drafts are taken back and nothing was sent", async () => {
  fail = { "POST /draft_notes": "glab: HTTP 502" }
  const slow = await thrown(review("COMMENT"))
  expect(slow.details).toMatchObject({ notSent: true })
  expect(slow.details?.maybeApplied).toBeUndefined()
  expect(slow.message).toEndWith("Nothing was published.")
  expect(drafts).toEqual([])

  fail = { "POST /approve": "glab: 403 Forbidden (HTTP 403)" }
  expect((await thrown(review("APPROVE"))).message).toContain("did not take your approval")
  expect(drafts).toEqual([])
  expect(published).toEqual([])
})

test("when the outcome is not known, it says so", async () => {
  fail = { "POST /draft_notes/bulk_publish": "glab: HTTP 502" }
  const e = await thrown(review("APPROVE"))
  expect(e.details?.maybeApplied).toBe(true)
  expect(e.message).toStartWith("Your approval is on GitLab.")
})

test("a line that is not in the diff, or a commit that is not the latest, sends nothing", async () => {
  expect((await thrown(review("COMMENT", [comment(99)]))).code).toBe("conflict")
  const old = client().submitReview(PR, { event: "COMMENT", body: "x", commitSha: BASE, comments: [comment(11)] })
  expect((await thrown(old)).code).toBe("head_moved")
  expect(log).toEqual([])
})
