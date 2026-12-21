import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { FileTouch, PRDetails, PRFile, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { ToolRunner } from "../ports.ts"
import { createSessions, githubSlug, WINDOW_MS } from "./index.ts"

const SRC_DIR = path.resolve(import.meta.dir, "../../../../src")
const { githubSlug: legacyGithubSlug } = (await import(path.join(SRC_DIR, "discover.ts"))) as {
  githubSlug(remote: string): string | undefined
}

let tempRoot = ""
let repoDir = ""
let worktreeDir = ""
let homeDir = ""

function runGit(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd })
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`)
  return proc.stdout.toString("utf8")
}

beforeAll(() => {
  tempRoot = mkdtempSync(path.join(tmpdir(), "mf-1c-discover-"))
  repoDir = path.join(tempRoot, "widget")
  worktreeDir = path.join(tempRoot, "worktrees", "wt-feat")
  homeDir = path.join(tempRoot, "home")
  mkdirSync(repoDir, { recursive: true })
  mkdirSync(path.dirname(worktreeDir), { recursive: true })
  mkdirSync(homeDir, { recursive: true })

  // Create a real local git repo + worktree with a GitHub remote
  runGit(repoDir, ["init", "-b", "main"])
  runGit(repoDir, ["config", "user.email", "test@example.com"])
  runGit(repoDir, ["config", "user.name", "Test User"])
  runGit(repoDir, ["remote", "add", "origin", "git@github.com:Acme/Widget.git"])
  mkdirSync(path.join(repoDir, "src"), { recursive: true })
  writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1\n")
  runGit(repoDir, ["add", "."])
  runGit(repoDir, ["commit", "-m", "init"])
  runGit(repoDir, ["worktree", "add", "-b", "feat/login", worktreeDir])
})

afterAll(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
})

describe("githubSlug parity", () => {
  test("matches src/discover.ts across https, ssh, git@, and non-github URLs", () => {
    const remotes = [
      "https://github.com/Acme/Widget.git",
      "https://github.com/Acme/Widget/",
      "git@github.com:Acme/Widget.git",
      "ssh://git@github.com/Acme/Widget",
      "https://gitlab.com/acme/widget.git",
      "",
    ]
    for (const r of remotes) {
      expect(githubSlug(r)).toBe(legacyGithubSlug(r))
    }
  })
})

describe("discoverSessions", () => {
  test("discovers recent Claude, Antigravity, and OpenCode sessions within 14-day window with evidence labels", async () => {
    const now = Date.parse("2026-12-21T12:00:00.000Z")
    const recentTime = new Date(now - 2 * 24 * 3600 * 1000) // 2 days ago
    const staleTime = new Date(now - WINDOW_MS - 3600 * 1000) // > 14 days ago

    // 1. Claude sessions in fake homeDir: one recent (mentions PR + on branch + edits 1 file), one stale (>14 days), one unrelated
    const claudeProjDir = path.join(homeDir, ".claude", "projects", "widget")
    mkdirSync(claudeProjDir, { recursive: true })

    const recentClaude = path.join(claudeProjDir, "claude-recent.jsonl")
    writeFileSync(
      recentClaude,
      [
        JSON.stringify({
          type: "user",
          timestamp: recentTime.toISOString(),
          cwd: worktreeDir,
          gitBranch: "feat/login",
          message: { role: "user", content: "Work on https://github.com/acme/widget/pull/99" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: recentTime.toISOString(),
          cwd: worktreeDir,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "Edit",
                input: { file_path: path.join(worktreeDir, "src/app.ts"), old_string: "1", new_string: "2" },
              },
            ],
          },
        }),
      ].join("\n"),
    )
    utimesSync(recentClaude, recentTime, recentTime)

    const staleClaude = path.join(claudeProjDir, "claude-stale.jsonl")
    writeFileSync(
      staleClaude,
      JSON.stringify({
        type: "user",
        timestamp: staleTime.toISOString(),
        cwd: repoDir,
        message: { role: "user", content: "Old session https://github.com/acme/widget/pull/99" },
      }),
    )
    utimesSync(staleClaude, staleTime, staleTime)

    // 2. Antigravity conversation in fake homeDir (SQLite DB + transcript)
    const agId = "conv_disc_12345678"
    const agLogDir = path.join(homeDir, ".gemini", "antigravity", "brain", agId, ".system_generated", "logs")
    mkdirSync(agLogDir, { recursive: true })
    writeFileSync(
      path.join(agLogDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: recentTime.toISOString(),
          content: "<USER_REQUEST>Review https://github.com/acme/widget/pull/99</USER_REQUEST>",
        }),
      ].join("\n"),
    )
    const agDbPath = path.join(homeDir, ".gemini", "antigravity", "conversation_summaries.db")
    const agDb = new Database(agDbPath)
    agDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT DEFAULT '',
        title TEXT,
        agent_name TEXT,
        workspace_uris TEXT,
        last_modified_time TEXT
      );
    `)
    agDb
      .query("INSERT INTO conversation_summaries VALUES (?, '', 'PR work', '', ?, ?)")
      .run(agId, JSON.stringify([`file://${repoDir}`]), recentTime.toISOString().replace("T", " ").slice(0, 19))
    agDb.close()

    // 3. Mock ToolRunner: real git, mocked opencode list + export
    const ocSessionId = "ses_oc_recent"
    const ocExportCalls: string[] = []
    const tools: ToolRunner = {
      async resolve(tool) {
        return tool === "git" || tool === "opencode" ? `/usr/bin/${tool}` : undefined
      },
      reset() {},
      async run(tool, args, opts) {
        if (tool === "git") {
          return { stdout: runGit(opts?.cwd ?? repoDir, args), stderr: "" }
        }
        if (tool === "opencode" && args[0] === "session" && args[1] === "list") {
          return {
            stdout: JSON.stringify([
              { id: ocSessionId, updated: recentTime.getTime(), directory: repoDir },
              { id: "ses_oc_stale", updated: staleTime.getTime(), directory: repoDir },
            ]),
            stderr: "",
          }
        }
        if (tool === "opencode" && args[0] === "session" && args[1] === "export") {
          const id = args[args.length - 1] ?? ""
          ocExportCalls.push(id)
          return {
            stdout: JSON.stringify({
              info: { id, time: { updated: recentTime.getTime() } },
              messages: [
                { id: "1", type: "user", text: "Update src/login.ts", time: { created: recentTime.getTime() } },
                {
                  id: "2",
                  type: "assistant",
                  time: { created: recentTime.getTime() + 1000 },
                  content: [
                    {
                      type: "tool",
                      name: "write",
                      state: { status: "completed", input: { filePath: path.join(repoDir, "src/login.ts"), content: "export {}\n" } },
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          }
        }
        throw new Error(`unexpected tool: ${tool} ${args.join(" ")}`)
      },
    }

    const touchCache = new Map<string, { sig: string; touches: FileTouch[] }>()
    const store = {
      listSessions: ({ since }: { since: number }): SessionRef[] =>
        [{ agent: "claude-code" as const, sessionId: "already-attached", cwd: repoDir, recordedAt: recentTime.getTime() }].filter(
          (s) => s.recordedAt >= since,
        ),
      getTouches: (ref: Pick<SessionRef, "agent" | "sessionId">) => touchCache.get(`${ref.agent}:${ref.sessionId}`),
      putTouches: (ref: Pick<SessionRef, "agent" | "sessionId">, val: { sig: string; touches: FileTouch[] }) => {
        touchCache.set(`${ref.agent}:${ref.sessionId}`, val)
      },
    }

    const sessions = createSessions({ store, tools, clock: { now: () => now }, homeDir })
    const pr: PRRecord = {
      id: "acme-widget-99",
      url: "https://github.com/acme/widget/pull/99",
      owner: "acme",
      repo: "widget",
      number: 99,
      agent: "manual",
      sessions: [{ agent: "claude-code", sessionId: "already-attached", cwd: repoDir, recordedAt: recentTime.getTime() }],
      createdAt: now,
      updatedAt: now,
    }
    const files: PRFile[] = [
      { path: "src/app.ts", status: "modified", additions: 1, deletions: 1 },
      { path: "src/login.ts", status: "added", additions: 1, deletions: 0 },
    ]
    const details: PRDetails = {
      title: "Add login",
      body: "",
      state: "OPEN",
      headRef: "feat/login",
      baseRef: "main",
      headSha: "abc",
      baseSha: "def",
      author: "dev",
      additions: 2,
      deletions: 1,
      changedFiles: 2,
    }

    const res = await sessions.discover(pr, files, details)

    // Must prefer main checkout (repoDir) over worktree (worktreeDir)
    expect(res.directory).toBe(runGit(repoDir, ["rev-parse", "--show-toplevel"]).trim())
    // Must NOT mutate pr.sessions
    expect(pr.sessions).toHaveLength(1)
    // Stale sessions excluded; already-attached excluded; 3 recent sessions found
    expect(res.candidates).toBe(3)
    expect(res.sessions).toHaveLength(3)

    const byId = new Map(res.sessions.map((s) => [s.sessionId, s]))
    expect(byId.get("claude-recent")?.discovered).toBe(true)
    expect(byId.get("claude-recent")?.evidence).toEqual(["mentions PR", "on branch feat/login", "edited 1 PR file"])
    expect(byId.get(agId)?.evidence).toEqual(["mentions PR"])
    expect(byId.get(ocSessionId)?.evidence).toEqual(["edited 1 PR file"])
    expect(ocExportCalls).toEqual([ocSessionId])

    // Second discover run uses cached touches for OpenCode without re-exporting
    const res2 = await sessions.discover(pr, files, details)
    expect(res2.sessions).toHaveLength(3)
    expect(ocExportCalls).toEqual([ocSessionId])
  })

  test("transient OpenCode export failure does not poison touch cache", async () => {
    const now = Date.parse("2026-12-21T12:00:00.000Z")
    const updated = now - 3600 * 1000
    const ocSessionId = "ses_oc_flaky"
    let attempt = 0

    const tools: ToolRunner = {
      async resolve(tool) {
        return tool === "git" || tool === "opencode" ? `/usr/bin/${tool}` : undefined
      },
      reset() {},
      async run(tool, args, opts) {
        if (tool === "git") return { stdout: runGit(opts?.cwd ?? repoDir, args), stderr: "" }
        if (tool === "opencode" && args[0] === "session" && args[1] === "list") {
          return { stdout: JSON.stringify([{ id: ocSessionId, updated, directory: repoDir }]), stderr: "" }
        }
        if (tool === "opencode" && args[0] === "session" && args[1] === "export") {
          attempt++
          if (attempt === 1) throw new Error("timeout")
          return {
            stdout: JSON.stringify({
              info: { id: ocSessionId, time: { updated } },
              messages: [
                { id: "1", type: "user", text: "Edit app", time: { created: updated } },
                {
                  id: "2",
                  type: "assistant",
                  time: { created: updated + 10 },
                  content: [
                    {
                      type: "tool",
                      name: "edit",
                      state: { status: "completed", input: { filePath: path.join(repoDir, "src/app.ts"), oldString: "1", newString: "2" } },
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          }
        }
        throw new Error(`unexpected: ${tool}`)
      },
    }

    const touchCache = new Map<string, { sig: string; touches: FileTouch[] }>()
    let putCalls = 0
    const store = {
      listSessions: () => [],
      getTouches: (ref: Pick<SessionRef, "agent" | "sessionId">) => touchCache.get(`${ref.agent}:${ref.sessionId}`),
      putTouches: (ref: Pick<SessionRef, "agent" | "sessionId">, val: { sig: string; touches: FileTouch[] }) => {
        putCalls++
        touchCache.set(`${ref.agent}:${ref.sessionId}`, val)
      },
    }

    const sessions = createSessions({ store, tools, clock: { now: () => now }, homeDir: path.join(tempRoot, "empty-home") })
    const pr: PRRecord = {
      id: "acme-widget-100",
      url: "https://github.com/acme/widget/pull/100",
      owner: "acme",
      repo: "widget",
      number: 100,
      agent: "manual",
      directory: repoDir,
      sessions: [],
      createdAt: now,
      updatedAt: now,
    }
    const files: PRFile[] = [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 1 }]

    // First attempt: export fails -> no cache write, session skipped
    const first = await sessions.discover(pr, files)
    expect(first.sessions).toEqual([])
    expect(putCalls).toBe(0)

    // Second attempt: export succeeds -> touches cached & session discovered
    const second = await sessions.discover(pr, files)
    expect(second.sessions).toHaveLength(1)
    expect(second.sessions[0]?.sessionId).toBe(ocSessionId)
    expect(second.sessions[0]?.evidence).toEqual(["edited 1 PR file"])
    expect(putCalls).toBe(1)
    expect(touchCache.get(`opencode:${ocSessionId}`)?.touches.length).toBe(1)
  })
})
