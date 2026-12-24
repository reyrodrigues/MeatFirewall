import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import type { AppError } from "@meatfirewall/shared"
import { createToolRunner, redact, type ToolRunnerOptions } from "../../src/tools/index.ts"
import { fakeGh, script, tempDir } from "./fake-gh.ts"

// Every fake `gh` call starts a process; a busy machine can need more than 5 s for a few of them.
setDefaultTimeout(30_000)

const failure = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a failure")
    },
    (e: AppError) => e,
  )

function world(over: Partial<ToolRunnerOptions> = {}, env: Record<string, string> = {}) {
  const dir = tempDir()
  process.env.MEATFIREWALL_HOME = join(dir, "mf")
  const home = join(dir, "home")
  for (const d of ["home", "path", "known", "login", "override", "system"]) mkdirSync(join(dir, d))
  // Not the real /usr/bin, where some systems have a gh.
  symlinkSync(Bun.which("sleep")!, join(dir, "system", "sleep"))
  const tool = (folder: string, name: string, body = 'echo "$0"') => script(join(dir, folder, name), `#!/bin/sh\n${body}\n`)
  const shell = (body: string) => script(join(dir, "shell"), `#!/bin/sh\n${body}\n`)
  const noisy = shell(
    `echo "Welcome back!"; echo "PATH=/nonsense"; echo oops >&2; PATH="${join(dir, "login")}:$PATH"; export PATH; exec /bin/sh -c "$2"`,
  )
  const make = () =>
    createToolRunner({
      home,
      env: { PATH: `relative:${join(dir, "path")}:${join(dir, "system")}`, SHELL: noisy, ...env },
      wellKnownDirs: [join(dir, "known")],
      ...over,
    })
  return { dir, home, tool, shell, make }
}

describe("resolve", () => {
  test("override, then PATH, then well-known folders, then the login shell", async () => {
    const overrides: { gh?: string } = {}
    const w = world({ overrides: () => overrides })
    const runner = w.make()
    expect(await runner.resolve("gh")).toBeUndefined()
    const login = w.tool("login", "gh")
    expect(await runner.resolve("gh")).toBeUndefined() // cached
    runner.reset()
    expect(await runner.resolve("gh")).toBe(login)
    const known = w.tool("known", "gh")
    runner.reset()
    expect(await runner.resolve("gh")).toBe(known)
    const onPath = w.tool("path", "gh")
    runner.reset()
    expect(await runner.resolve("gh")).toBe(onPath)
    overrides.gh = w.tool("override", "gh")
    expect(await runner.resolve("gh")).toBe(overrides.gh)
    overrides.gh = w.tool("override", "not-gh")
    expect(await runner.resolve("gh")).toBeUndefined()
  })

  test("a broken override is reported, not replaced", async () => {
    const w = world({ overrides: () => ({ gh: "/nope/gh" }) })
    w.tool("path", "gh")
    const runner = w.make()
    expect(await runner.resolve("gh")).toBeUndefined()
    const err = await failure(runner.run("gh", []))
    expect(err.code).toBe("tool_missing")
    expect(err.message).toContain("/nope/gh")
  })

  test("skips files that are not executable, and folders", async () => {
    const w = world()
    chmodSync(w.tool("path", "gh"), 0o644)
    mkdirSync(join(w.dir, "path", "agy"))
    const runner = w.make()
    expect(await runner.resolve("gh")).toBeUndefined()
    expect(await runner.resolve("agy")).toBeUndefined()
  })

  test("a hanging login shell times out; a background job holding its output does not stall", async () => {
    const w = world({ loginShellTimeoutMs: 1500 })
    const runner = w.make()
    w.shell("sleep 20")
    let started = Date.now()
    expect(await runner.resolve("gh")).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(5000)

    const gh = w.tool("login", "gh")
    w.shell(`sleep 20 &\nPATH="${join(w.dir, "login")}:$PATH"; export PATH; exec /bin/sh -c "$2"`)
    runner.reset()
    started = Date.now()
    expect(await runner.resolve("gh")).toBe(gh)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  test("never runs the git stub without developer tools", async () => {
    const w = world()
    const marker = join(w.dir, "ran")
    const stub = w.tool("path", "git", `touch "${marker}"`)
    // A shell that reports no PATH, so only the folder under test is searched.
    const base = { home: w.home, env: { PATH: join(w.dir, "path"), SHELL: w.shell("exit 1") }, wellKnownDirs: [], stubPaths: [stub] }
    const none = script(join(w.dir, "xcode-none"), "#!/bin/sh\nexit 2\n")
    expect(await createToolRunner({ ...base, xcodeSelect: none }).resolve("git")).toBeUndefined()
    expect(existsSync(marker)).toBe(false)

    mkdirSync(join(w.dir, "dev/usr/bin"), { recursive: true })
    w.tool("dev/usr/bin", "git")
    const some = script(join(w.dir, "xcode-some"), `#!/bin/sh\necho "${join(w.dir, "dev")}"\n`)
    expect(await createToolRunner({ ...base, xcodeSelect: some }).resolve("git")).toBe(stub)
  })
})

describe("run", () => {
  test("passes arguments untouched, sends stdin, and reads both streams without deadlock", async () => {
    const w = world()
    w.tool(
      "path",
      "gh",
      `for a in "$@"; do printf '[%s]' "$a"; done; cat; i=0; while [ $i -lt 3000 ]; do echo "0123456789012345678901234567890123456789" >&2; echo "0123456789012345678901234567890123456789"; i=$((i+1)); done`,
    )
    const { stdout, stderr } = await w.make().run("gh", ["a b", "$(echo no)", ";"], { input: "from stdin" })
    expect(stdout.startsWith("[a b][$(echo no)][;]from stdin")).toBe(true)
    expect(stderr.length).toBe(3000 * 41)
  })

  test("gives the child a PATH with the tool's and git's folders, and no debug settings", async () => {
    const w = world({}, { GH_DEBUG: "api", GH_HOST: "evil.example", PATH: "" })
    const gh = w.tool("known", "gh", 'echo "$PATH|$GH_DEBUG|$GH_HOST|$GH_PROMPT_DISABLED"')
    w.tool("login", "git")
    const [path, debug, host, prompt] = (await w.make().run("gh", [])).stdout.trim().split("|")
    const dirs = path!.split(":")
    expect(dirs[0]).toBe(join(gh, ".."))
    expect(dirs).toContain(join(w.dir, "login"))
    expect([debug, host, prompt]).toEqual(["", "", "1"])
  })

  test("strips GitHub tokens from non-gh tools and provider keys from agent CLIs", async () => {
    const w = world(
      {},
      {
        GH_TOKEN: "ghp_secret",
        GITHUB_TOKEN: "ghp_other",
        GITLAB_TOKEN: "glpat_secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
      },
    )
    w.tool("path", "gh", 'echo "$GH_TOKEN|$GITHUB_TOKEN|$GITLAB_TOKEN"')
    w.tool("path", "opencode", 'echo "$GH_TOKEN|$GITHUB_TOKEN|$GITLAB_TOKEN|$ANTHROPIC_API_KEY|$SSH_AUTH_SOCK"')
    w.tool("path", "git", 'echo "$GH_TOKEN|$GITHUB_TOKEN|$GITLAB_TOKEN"')
    const runner = w.make()
    expect((await runner.run("gh", [])).stdout.trim()).toBe("ghp_secret|ghp_other|")
    expect((await runner.run("git", [])).stdout.trim()).toBe("||")
    expect((await runner.run("opencode", [])).stdout.trim()).toBe("||||")
  })

  test("a timeout kills the whole process group", async () => {
    const w = world()
    const pidFile = join(w.dir, "pid")
    w.tool("path", "gh", `sleep 20 & echo $! > "${pidFile}"; wait`)
    const err = await failure(w.make().run("gh", [], { timeoutMs: 1500 }))
    expect(err.code).toBe("timeout")
    expect(err.details?.stdout).toBeUndefined()
    await Bun.sleep(200)
    // Signal 0 only asks whether the grandchild still exists.
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow()
  })

  test("abort, before and during", async () => {
    const w = world()
    w.tool("path", "gh", "sleep 20")
    const runner = w.make()
    const before = new AbortController()
    before.abort()
    expect((await failure(runner.run("gh", [], { signal: before.signal }))).code).toBe("aborted")
    const during = new AbortController()
    const started = Date.now()
    setTimeout(() => during.abort(), 300)
    expect((await failure(runner.run("gh", [], { signal: during.signal }))).code).toBe("aborted")
    expect(Date.now() - started).toBeLessThan(5000)
  })

  test("caps output with a clear error", async () => {
    const w = world()
    w.tool("path", "gh", "head -c 3000000 /dev/zero")
    const err = await failure(w.make().run("gh", [], { maxBytes: 1024 * 1024 }))
    expect(err.message).toBe("Output of gh was larger than 1 MB")
    expect(err.details?.reason).toBe("output_too_large")
  })

  test("a failure carries the exit code and redacted output", async () => {
    const w = world()
    const token = "gho_" + "Z9".repeat(18)
    w.tool("path", "gh", `echo "bad ${token}" >&2; exit 3`)
    const err = await failure(w.make().run("gh", ["secret-argument"]))
    expect(err.code).toBe("github")
    expect(err.details?.exitCode).toBe(3)
    const all = err.message + JSON.stringify(err.details)
    expect(all).not.toContain(token)
    expect(all).not.toContain("secret-argument")
    expect(redact("https://u:p@example.com Authorization: token abc")).toBe("https://[redacted]@example.com Authorization: [redacted]")
  })

  test("a missing folder is not mistaken for a missing tool", async () => {
    const w = world()
    w.tool("path", "gh")
    expect((await failure(w.make().run("gh", [], { cwd: join(w.dir, "missing") }))).code).toBe("not_found")
  })
})

describe("status", () => {
  test("reports versions and the signed-in login", async () => {
    const f = fakeGh()
    f.rules({ match: "--version", stdout: "gh version 2.81.0 (2025-09-30)\nurl\n" }, { match: "user --jq .login", stdout: "octo\n" })
    const got = await f.tools.status()
    expect(got.ghLogin).toBe("octo")
    expect(got.tools.find((t) => t.name === "gh")).toEqual({ name: "gh", path: f.gh, version: "2.81.0", ok: true, detail: null })
    expect(got.tools.find((t) => t.name === "agy")).toEqual({ name: "agy", path: null, version: null, ok: false, detail: "Not found" })
  })

  test("signed out is not ok; offline still is", async () => {
    const f = fakeGh()
    f.rules({ match: "--version", stdout: "gh version 2.81.0\n" }, { match: "user", code: 4, stderr: "please run: gh auth login" })
    const out = (await f.tools.status()).tools.find((t) => t.name === "gh")!
    expect(out.ok).toBe(false)
    expect(out.detail).toContain("gh auth login")
    f.rules({ match: "--version", stdout: "gh version 2.81.0\n" }, { match: "user", code: 1, stderr: "error connecting to api.github.com" })
    const off = await f.tools.status({ recheck: true })
    expect(off.ghLogin).toBeNull()
    expect(off.tools.find((t) => t.name === "gh")!.ok).toBe(true)
  })
})
