import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { zstdCompressSync } from "node:zlib"
import type { FileTouch, PRDetails, PRFile, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { ToolRunner } from "../ports.ts"
import { codexFiles, codexMessages, codexTouches, createSessions, parseCodexRollout, WINDOW_MS } from "./index.ts"

const now = Date.parse("2026-12-21T12:00:00.000Z")
const at = new Date(now - 2 * 24 * 3600 * 1000)
const uuid = (n: number) => `01a1f000-0000-7000-8000-${String(n).padStart(12, "0")}`

let root = ""
let repo = ""
let homes = 0
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "mf-codex-"))
  repo = path.join(root, "widget")
  mkdirSync(repo)
  for (const args of [
    ["init", "-b", "main"],
    ["remote", "add", "origin", "git@github.com:Acme/Widget.git"],
  ])
    expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0)
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const newHome = () => path.join(root, `home-${homes++}`)
const line = (type: string, payload: object) => JSON.stringify({ timestamp: at.toISOString(), type, payload })
const meta = (id: string, over: object = {}) =>
  line("session_meta", { id, session_id: id, cwd: repo, source: "cli", history_mode: "paginated", ...over })
const item = (value: object) => line("event_msg", { type: "item_completed", item: value })
const user = (text: string) => item({ type: "UserMessage", id: `u-${text}`, content: [{ type: "text", text }] })
const agent = (text: string) => item({ type: "AgentMessage", id: `a-${text}`, content: [{ type: "Text", text }] })
const edit = (id: string, file: string, status = "completed") =>
  item({
    type: "FileChange",
    id,
    status,
    changes: { [file]: { type: "update", unified_diff: "@@ -1,2 +1,2 @@\n context\n-old line\n+new line\n", move_path: null } },
  })

function save(home: string, id: string, lines: string[], over: { dir?: string; zst?: boolean; when?: Date; revert?: string } = {}) {
  const dir = path.join(home, ".codex", over.dir ?? "sessions/2026/12/19")
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-2026-12-19T12-00-0${over.revert ? 1 : 0}-${id}${over.revert ? `_${over.revert}` : ""}.jsonl`)
  const name = over.zst ? `${file}.zst` : file
  writeFileSync(name, over.zst ? zstdCompressSync(lines.join("\n")) : lines.join("\n"))
  utimesSync(name, over.when ?? at, over.when ?? at)
  return name
}
const ref = (id: string): SessionRef => ({ agent: "codex", sessionId: id, cwd: repo, recordedAt: now })

describe("parseCodexRollout", () => {
  test("reads messages, edits and commands of a paginated thread", () => {
    const { messages, touches } = parseCodexRollout(
      [
        meta(uuid(1)),
        line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context/>" }] }),
        user("Rename it"),
        agent("I will rename it."),
        edit("e1", path.join(repo, "src/app.ts")),
        edit("e2", path.join(repo, "src/refused.ts"), "declined"),
        item({
          type: "FileChange",
          id: "e3",
          status: "completed",
          changes: {
            [path.join(repo, "new.ts")]: { type: "add", content: "hello\n" },
            [path.join(repo, "gone.ts")]: { type: "delete", content: "bye\n" },
            [path.join(repo, "from.ts")]: { type: "update", unified_diff: "", move_path: path.join(repo, "to.ts") },
          },
        }),
        item({
          type: "CommandExecution",
          id: "c1",
          status: "completed",
          command: ["/bin/zsh", "-lc", "rm old.ts"],
          cwd: pathToFileURL(repo).href,
        }),
        item({ type: "CommandExecution", id: "c2", status: "failed", command: ["/bin/zsh", "-lc", "rm nope.ts"], cwd: repo }),
        // The model's own call, of which the events above are the outcome.
        line("response_item", { type: "function_call", name: "exec_command", call_id: "x", arguments: '{"cmd":"rm old.ts"}' }),
        '{"timestamp": "half a li',
      ].join("\n"),
    )
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Rename it"],
      ["assistant", "I will rename it."],
    ])
    expect(messages[1]!.tools).toContain("exec_command(rm old.ts)")
    expect(touches.map((t) => [t.op, path.relative(repo, t.path || repo)])).toEqual([
      ["edit", "src/app.ts"],
      ["write", "new.ts"],
      ["delete", "gone.ts"],
      ["edit", "from.ts"],
      ["edit", "to.ts"],
      ["shell", ""],
    ])
    expect(touches[0]).toMatchObject({
      tool: "apply_patch",
      change: "- old line\n+ new line",
      prompt: "Rename it",
      rationale: "I will rename it.",
      timestamp: at.getTime(),
    })
    expect(touches.at(-1)).toMatchObject({ targets: ["old.ts"], cwd: repo })
  })

  test("reads an older thread, whose commands are only in the model's calls", () => {
    const call = (id: string, cmd: string, code: number) => [
      line("response_item", {
        type: "function_call",
        name: "exec_command",
        call_id: id,
        arguments: JSON.stringify({ cmd, workdir: "pkg" }),
      }),
      line("response_item", {
        type: "function_call_output",
        call_id: id,
        output: `Wall time: 0.1 seconds\nProcess exited with code ${code}\n`,
      }),
    ]
    const patch = (id: string, success: boolean) =>
      line("event_msg", { type: "patch_apply_end", call_id: id, success, changes: { "/r/a.ts": { type: "add", content: "x" } } })
    const { messages, touches } = parseCodexRollout(
      [
        meta(uuid(1), { history_mode: undefined, cwd: "/r" }),
        line("event_msg", { type: "user_message", message: "Do it" }),
        line("event_msg", { type: "agent_message", message: "Doing it" }),
        patch("p1", true),
        patch("p2", false),
        ...call("c1", "rm a.txt", 0),
        ...call("c2", "rm b.txt", 1),
      ].join("\n"),
    )
    expect(messages.map((m) => m.text)).toEqual(["Do it", "Doing it"])
    expect(touches.map((t) => [t.op, t.path, t.targets, t.cwd])).toEqual([
      ["write", "/r/a.ts", undefined, "/r"],
      ["shell", "", ["a.txt"], "/r/pkg"],
    ])
  })
})

describe("Codex files", () => {
  test("finds a thread by its id once archived and compressed", async () => {
    const home = newHome()
    save(home, uuid(1), [meta(uuid(1)), user("Hi"), edit("e1", "/r/a.ts")], { dir: "archived_sessions", zst: true })
    expect((await codexMessages(ref(uuid(1)), home)).map((m) => m.text)).toContain("Hi")
    expect(await codexTouches(ref(uuid(1)), undefined, home)).toHaveLength(1)
  })

  test("counts what a reverted thread copied once", async () => {
    const home = newHome()
    const before = [meta(uuid(1)), user("Hi"), edit("e1", "/r/a.ts")]
    save(home, uuid(1), before)
    save(home, uuid(1), [...before, user("Again"), edit("e2", "/r/b.ts")], { revert: uuid(9) })
    expect((await codexTouches(ref(uuid(1)), undefined, home)).map((t) => t.path)).toEqual(["/r/a.ts", "/r/b.ts"])
    expect((await codexMessages(ref(uuid(1)), home)).filter((m) => m.role === "user").map((m) => m.text)).toEqual(["Hi", "Again"])
  })

  test("adds the edits of subagents, at any depth, and of nobody else", async () => {
    const home = newHome()
    const child = (parent: string) => ({ source: { subagent: { thread_spawn: { parent_thread_id: parent, agent_nickname: "Ada" } } } })
    save(home, uuid(1), [meta(uuid(1)), user("Hi")])
    save(home, uuid(2), [
      meta(uuid(2), child(uuid(1))),
      line("response_item", { type: "agent_message", content: [{ type: "input_text", text: "Fix b" }] }),
      edit("e2", "/r/b.ts"),
    ])
    save(home, uuid(3), [meta(uuid(3), child(uuid(2))), edit("e3", "/r/c.ts")])
    save(home, uuid(4), [meta(uuid(4)), edit("e4", "/r/d.ts")])
    const touches = await codexTouches(ref(uuid(1)), undefined, home)
    expect(touches.map((t) => t.path)).toEqual(["/r/b.ts", "/r/c.ts"])
    expect(touches[0]).toMatchObject({ prompt: "Fix b", subagent: "Ada (00000002)" })
  })

  test("does not follow a link out of the Codex folder", async () => {
    const home = newHome()
    const real = save(home, uuid(1), [meta(uuid(1))], { dir: "elsewhere" })
    const dir = path.join(home, ".codex", "sessions")
    mkdirSync(dir)
    symlinkSync(real, path.join(dir, path.basename(real)))
    expect(await codexFiles(uuid(1), home)).toEqual([])
  })
})

test("discovers the Codex threads that worked on a pull request", async () => {
  const home = newHome()
  const remote = { repository_url: "https://github.com/acme/widget.git" }
  const gone = path.join(root, "deleted-worktree")
  save(home, uuid(1), [meta(uuid(1)), user("See https://github.com/acme/widget/pull/7")])
  save(home, uuid(2), [meta(uuid(2), { cwd: gone, git: { ...remote, branch: "feat/x" } }), edit("e", path.join(gone, "src/app.ts"))])
  save(home, uuid(3), [meta(uuid(3)), user("Something else")])
  save(home, uuid(4), [meta(uuid(4), { cwd: root }), user("See https://github.com/acme/widget/pull/7")])
  save(home, uuid(5), [meta(uuid(5)), user("See https://github.com/acme/widget/pull/7")], { when: new Date(now - WINDOW_MS - 1000) })
  save(home, uuid(6), [meta(uuid(6), { thread_source: "subagent", parent_thread_id: uuid(3) }), edit("s", path.join(repo, "src/app.ts"))])

  const tools: ToolRunner = {
    resolve: async () => undefined,
    reset() {},
    async run(tool, args, opts) {
      if (tool !== "git") throw new Error("not installed")
      const proc = Bun.spawnSync(["git", ...args], { cwd: opts?.cwd })
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
      return { stdout: proc.stdout.toString(), stderr: "" }
    },
  }
  const cache = new Map<string, { sig: string; touches: FileTouch[] }>()
  const sessions = createSessions({
    store: {
      listSessions: () => [],
      getTouches: (r) => cache.get(r.sessionId),
      putTouches: (r, v) => void cache.set(r.sessionId, v),
    },
    tools,
    clock: { now: () => now },
    homeDir: home,
  })
  const pr: PRRecord = {
    id: "acme-widget-7",
    url: "https://github.com/acme/widget/pull/7",
    owner: "acme",
    repo: "widget",
    number: 7,
    agent: "manual",
    sessions: [],
    createdAt: now,
    updatedAt: now,
  }
  const files: PRFile[] = [{ path: "src/app.ts", status: "modified", additions: 1, deletions: 1 }]
  const found = await sessions.discover(pr, files, { headRef: "feat/x", baseRef: "main" } as PRDetails)
  expect(found.sessions.map((s) => [s.agent, s.sessionId, s.evidence])).toEqual([
    ["codex", uuid(1), ["mentions PR"]],
    ["codex", uuid(2), ["on branch feat/x", "edited 1 PR file"]],
    ["codex", uuid(3), ["edited 1 PR file"]],
  ])

  const attached = { ...pr, sessions: found.sessions }
  expect((await sessions.transcripts(attached)).map((t) => t.ref.sessionId)).toContain(uuid(1))
  expect((await sessions.fileMap(attached, files)).byFile["src/app.ts"]?.map((l) => [l.agent, l.edits])).toEqual([
    ["codex", 1],
    ["codex", 1],
  ])
})
