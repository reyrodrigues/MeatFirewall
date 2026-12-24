import { afterAll } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ToolRunner } from "../../src/ports.ts"
import { createInbox, type InboxDeps } from "../../src/capture/inbox.ts"
import { openStore } from "../../src/store/index.ts"

export const HOOK = path.join(import.meta.dir, "../../src/capture/mf-hook.sh")
export const fixture = (name: string) => readFileSync(path.join(import.meta.dir, "../../../../fixtures/4A", name), "utf8")

const made: string[] = []
/** A throwaway account: HOME and MEATFIREWALL_HOME both point into the temp folder. */
export function sandbox() {
  const root = mkdtempSync(path.join(tmpdir(), "mf-4a-"))
  made.push(root)
  const userHome = path.join(root, "user")
  const home = path.join(userHome, ".local", "share", "meatfirewall")
  mkdirSync(home, { recursive: true })
  process.env.HOME = userHome
  process.env.MEATFIREWALL_HOME = home
  return { root, userHome, home, inbox: path.join(home, "inbox") }
}
export const cleanup = () => afterAll(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

/** The script always gets a built environment, never the test runner's own. */
export function runHook(
  box: { userHome: string; home: string },
  input: string,
  opts: { agent?: string; shell?: string; script?: string; env?: Record<string, string> } = {},
) {
  const env = opts.env ?? { PATH: "/usr/bin:/bin", HOME: box.userHome, MEATFIREWALL_HOME: box.home }
  const res = spawnSync(opts.shell ?? "/bin/sh", [opts.script ?? HOOK, opts.agent ?? "claude-code"], { input, env, encoding: "utf8" })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

export const listInbox = (box: { inbox: string }) => {
  try {
    return readdirSync(box.inbox)
      .filter((n) => n !== "failed")
      .sort()
  } catch {
    return []
  }
}

export const prEvent = (cwd: string, url = "https://github.com/o/r/pull/7", extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    hook_event_name: "PostToolUse",
    session_id: "sess-1",
    transcript_path: "/tmp/none.jsonl",
    cwd,
    tool_name: "Bash",
    tool_input: { command: "cd . && gh pr create --fill" },
    tool_response: { stdout: `${url}\n`, stderr: "" },
    ...extra,
  })

export const sessionEvent = (cwd: string, id = "sess-0") =>
  JSON.stringify({ hook_event_name: "SessionStart", session_id: id, transcript_path: "/tmp/t.jsonl", cwd, source: "startup" })

export function fakeTools(answer: (args: string[], cwd?: string) => string | Error = () => new Error("no PR")) {
  const calls: { args: string[]; cwd?: string }[] = []
  const tools: ToolRunner = {
    resolve: async () => undefined,
    reset: () => {},
    async run(_tool, args, opts) {
      calls.push({ args, cwd: opts?.cwd })
      const out = answer(args, opts?.cwd)
      if (out instanceof Error) throw out
      return { stdout: out, stderr: "" }
    },
  }
  return { tools, calls }
}

export function harness(box = sandbox(), extra: Partial<InboxDeps> = {}) {
  let now = Date.now()
  const events: [string, unknown][] = []
  const logs: string[] = []
  const log = (msg: string, data?: Record<string, unknown>) => void logs.push(`${msg} ${JSON.stringify(data ?? {})}`)
  const clock = { now: () => now }
  const store = openStore({ home: box.home, clock })
  const deps: InboxDeps = {
    home: box.home,
    userHome: box.userHome,
    store,
    clock,
    events: { emit: (event, payload) => void events.push([event, payload]) },
    logger: { info: log, warn: log, error: log },
    ...extra,
  }
  return {
    ...box,
    deps,
    store,
    events,
    logs,
    inboxService: createInbox(deps),
    advance: (ms: number) => void (now += ms),
    named: (name: string) => events.filter((e) => e[0] === name).map((e) => e[1]),
  }
}
