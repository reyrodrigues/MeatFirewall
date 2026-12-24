import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { writeHookScript } from "../../src/capture/installers.ts"
import { HOOK, cleanup, listInbox, prEvent, runHook, sandbox, sessionEvent } from "./helpers.ts"

cleanup()

const shells = ["/bin/sh", "/bin/dash"].filter((s) => existsSync(s))
const only = (box: { inbox: string }) => {
  const names = listInbox(box)
  expect(names).toHaveLength(1)
  return path.join(box.inbox, names[0]!)
}

describe.each(shells)("mf-hook under %s", (shell) => {
  test("saves a PR event as one private file and says nothing", () => {
    const box = sandbox()
    const res = runHook(box, prEvent(box.root), { shell })
    expect(res).toEqual({ status: 0, stdout: "", stderr: "" })
    const file = only(box)
    expect(path.basename(file)).toMatch(/^p\.claude-code\.\d+\.\d+\.\w+\.json$/)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(box.inbox).mode & 0o777).toBe(0o700)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(saved).toMatchObject({ mf: 1, agent: "claude-code", cwd: box.root, branch: "", head: "" })
    expect(saved.payload).toEqual(JSON.parse(prEvent(box.root)))
  })

  test("saves session starts, and ignores other commands", () => {
    const box = sandbox()
    runHook(box, sessionEvent(box.root), { shell })
    expect(listInbox(box)[0]).toStartWith("s.claude-code.")
    const other = sandbox()
    runHook(other, prEvent(other.root, "x", { tool_input: { command: "git status" }, tool_response: { stdout: "" } }), { shell })
    expect(listInbox(other)).toEqual([])
  })

  test("prints {} for Antigravity whatever happens", () => {
    const box = sandbox()
    const start = JSON.stringify({ hookEventName: "SessionStart", conversationId: "c", workspacePaths: [box.root] })
    for (const input of ["", "not json", start]) {
      expect(runHook(box, input, { agent: "antigravity", shell })).toEqual({ status: 0, stdout: "{}\n", stderr: "" })
    }
    expect(JSON.parse(readFileSync(only(box), "utf8")).cwd).toBe(box.root)
  })

  test("survives malformed, empty, binary and oversized input", () => {
    const box = sandbox()
    for (const input of ["", "{", "\u0000\u0001garbage", "%s %d gh pr create \\", `gh pr create ${"x".repeat(5 * 1024 * 1024)}`]) {
      expect(runHook(box, input, { shell })).toEqual({ status: 0, stdout: "", stderr: "" })
    }
    // Only the short mention is kept, for the app to reject; the oversized one is not.
    expect(listInbox(box)).toHaveLength(1)
  })

  test("exits 0, quietly and without leftovers, when the disk refuses the write", () => {
    const box = sandbox()
    mkdirSync(box.inbox, { recursive: true })
    // A file size limit of zero makes every write fail, like a full disk.
    const res = spawnSync(shell, ["-c", `ulimit -f 0; exec ${shell} "$0" claude-code`, HOOK], {
      input: prEvent(box.root),
      env: { PATH: "/usr/bin:/bin", HOME: box.userHome, MEATFIREWALL_HOME: box.home },
      encoding: "utf8",
    })
    expect([res.status, res.stdout, res.stderr]).toEqual([0, "", ""])
    expect(listInbox(box)).toEqual([])
  })

  test("exits 0 when the inbox cannot be written", () => {
    const box = sandbox()
    mkdirSync(box.inbox, { recursive: true })
    chmodSync(box.inbox, 0o500)
    expect(runHook(box, prEvent(box.root), { shell })).toEqual({ status: 0, stdout: "", stderr: "" })
    chmodSync(box.inbox, 0o700)
    const blocked = sandbox()
    writeFileSync(blocked.inbox, "a file where the folder should be")
    expect(runHook(blocked, prEvent(blocked.root), { shell })).toEqual({ status: 0, stdout: "", stderr: "" })
  })
})

describe("mf-hook", () => {
  test("records the branch and head of the folder", () => {
    const box = sandbox()
    const repo = path.join(box.root, "a repo")
    mkdirSync(repo)
    const env = { PATH: "/usr/bin:/bin", HOME: box.userHome, GIT_CONFIG_NOSYSTEM: "1" }
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        env,
        encoding: "utf8",
      })
    git("init", "-q", "-b", 'feat/"quoted"')
    git("commit", "-q", "--allow-empty", "-m", "x")
    runHook(box, prEvent(repo))
    const saved = JSON.parse(readFileSync(only(box), "utf8"))
    expect(saved.branch).toBe('feat/"quoted"')
    expect(saved.head).toMatch(/^[0-9a-f]{40}$/)
    expect(saved.cwd).toBe(repo)
  })

  test("finds the app's folder from where it is installed, even one with quotes and spaces", () => {
    const box = sandbox()
    const home = path.join(box.root, "it's the home")
    const script = writeHookScript(home)
    runHook(box, prEvent(box.root), { script, env: { PATH: "/usr/bin:/bin", HOME: box.userHome } })
    expect(listInbox({ inbox: path.join(home, "inbox") })).toHaveLength(1)
    expect(listInbox(box)).toEqual([])
  })

  test("looks away while the app has an agent write a brief", () => {
    const box = sandbox()
    const env = { PATH: "/usr/bin:/bin", HOME: box.userHome, MEATFIREWALL_HOME: box.home, MEATFIREWALL_REVIEW: "1" }
    expect(runHook(box, prEvent(box.root), { env }).status).toBe(0)
    expect(listInbox(box)).toEqual([])
    runHook(box, prEvent(box.root), { env: { ...env, MEATFIREWALL_REVIEW: "" } })
    expect(listInbox(box)).toHaveLength(1)
  })

  test("does nothing, successfully, with no home at all", () => {
    const box = sandbox()
    expect(runHook(box, prEvent(box.root), { env: { PATH: "/usr/bin:/bin" } }).status).toBe(0)
    expect(listInbox(box)).toEqual([])
  })

  test("refuses a symlinked inbox", () => {
    const box = sandbox()
    const elsewhere = path.join(box.root, "elsewhere")
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, box.inbox)
    runHook(box, prEvent(box.root))
    expect(lstatSync(box.inbox).isSymbolicLink()).toBe(true)
    expect(listInbox({ inbox: elsewhere })).toEqual([])
  })

  test("stops adding files at the limit, counting session starts separately", () => {
    const box = sandbox()
    mkdirSync(box.inbox, { recursive: true })
    for (let i = 0; i < 500; i++) writeFileSync(path.join(box.inbox, `s.claude-code.${i}.json`), "{}")
    runHook(box, sessionEvent(box.root))
    expect(listInbox(box)).toHaveLength(500)
    runHook(box, prEvent(box.root))
    expect(listInbox(box)).toHaveLength(501)
  })

  test("is fast", () => {
    const box = sandbox()
    const started = performance.now()
    for (let i = 0; i < 10; i++) runHook(box, prEvent(box.root, "x", { tool_input: { command: "ls" }, tool_response: {} }))
    expect((performance.now() - started) / 10).toBeLessThan(250)
  })
})
