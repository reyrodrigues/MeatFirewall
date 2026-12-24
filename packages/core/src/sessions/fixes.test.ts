import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AppError, type PRDetails, type PRFile, type PRRecord } from "@meatfirewall/shared"
import type { Store, ToolRunner } from "../ports.ts"
import { createToolRunner } from "../tools/index.ts"
import { createSessions } from "./index.ts"

const root = mkdtempSync(path.join(tmpdir(), "mf-discover-fix-"))
process.env.MEATFIREWALL_HOME ??= path.join(root, "home-mf")
const repo = path.join(root, "repo")
const homeDir = path.join(root, "home")
const projects = path.join(homeDir, ".claude", "projects", "p")
const git = (...args: string[]) =>
  Bun.spawnSync(["git", "-C", repo, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })
const session = (id: string, branch: string, text: string, cwd = repo) =>
  writeFileSync(
    path.join(projects, `${id}.jsonl`),
    `${JSON.stringify({ type: "user", cwd, gitBranch: branch, sessionId: id, message: { role: "user", content: text } })}\n`,
  )

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  mkdirSync(projects, { recursive: true })
  git("init", "-q")
  git("remote", "add", "origin", "https://github.com/o/r.git")
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
  session("this-pr", "x", "see https://github.com/o/r/pull/1.")
  session("other-pr", "x", "see https://github.com/o/r/pull/12")
  for (const branch of ["main", "master", "trunk", "release", "topic"]) session(`on-${branch}`, branch, "hello")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const store = { listSessions: () => [], getTouches: () => undefined, putTouches: () => {} } as unknown as Store
const clock = { now: () => Date.now() }
const pr = (over: Partial<PRRecord> = {}): PRRecord => ({
  id: "o-r-1",
  url: "https://github.com/o/r/pull/1",
  owner: "o",
  repo: "r",
  number: 1,
  agent: "manual",
  sessions: [],
  createdAt: 0,
  updatedAt: 0,
  ...over,
})
const files: PRFile[] = [{ path: "zz.ts", status: "modified", additions: 1, deletions: 1 }]
/** Only git: the real opencode is slow and reads this person's own sessions. */
const gitOnly = (): ToolRunner => {
  const real = createToolRunner()
  return {
    ...real,
    run: (tool, args, opts) =>
      tool === "git" ? real.run(tool, args, opts) : Promise.reject(new AppError("tool_missing", "not in this test")),
  }
}
const SLOW = 60_000
const make = (tools: ToolRunner = gitOnly()) => createSessions({ store, tools, clock, homeDir })
const found = async (headRef: string, baseRef = "main") =>
  (await make().discover(pr(), files, { headRef, baseRef } as PRDetails)).sessions.map((s) => s.sessionId).sort()

describe("8: discovery evidence", () => {
  test(
    "/pull/1 is not /pull/12",
    async () => {
      expect(await found("nowhere")).toEqual(["this-pr"])
    },
    SLOW,
  )

  test(
    "a head branch that is a default branch says nothing",
    async () => {
      for (const head of ["main", "master", "trunk"]) expect(await found(head, "other")).toEqual(["this-pr"])
      expect(await found("release", "release")).toEqual(["this-pr"])
      expect(await found("topic")).toEqual(["on-topic", "this-pr"])
    },
    SLOW,
  )
})

describe("10: empty results are not remembered", () => {
  test(
    "a checkout or remote that appears later is found",
    async () => {
      const later = path.join(root, "later")
      session("late", "late-branch", "hello", later)
      const sessions = make()
      const look = async () =>
        (await sessions.discover(pr(), files, { headRef: "late-branch", baseRef: "main" } as PRDetails)).sessions.map((s) => s.sessionId)
      expect(await look()).not.toContain("late")
      mkdirSync(later)
      Bun.spawnSync(["git", "-C", later, "init", "-q"])
      expect(await look()).not.toContain("late")
      Bun.spawnSync(["git", "-C", later, "remote", "add", "origin", "https://github.com/o/r.git"])
      expect(await look()).toContain("late")
      expect((await sessions.discover(pr(), files, { headRef: "late-branch", baseRef: "main" } as PRDetails)).directory).toBeDefined()
    },
    SLOW,
  )
})

describe("9: OpenCode exports", () => {
  test("transcripts and the file map of one load share one export", async () => {
    let exports = 0
    const tools: ToolRunner = {
      resolve: async () => undefined,
      reset: () => {},
      async run(tool) {
        if (tool !== "opencode") return { stdout: "", stderr: "" }
        exports++
        await Bun.sleep(5)
        return { stdout: JSON.stringify({ info: { time: { updated: 1 } }, messages: [{ type: "user", text: "hello" }] }), stderr: "" }
      },
    }
    const sessions = make(tools)
    const record = pr({ sessions: [{ agent: "opencode", sessionId: "oc1", recordedAt: 0 }] })
    await Promise.all([sessions.transcripts(record), sessions.fileMap(record, files)])
    expect(exports).toBe(1)
  })
})
