import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AppError } from "@meatfirewall/shared"
import type { GitHub, PRKey, ToolRunner } from "../../src/ports.ts"
import { createToolRunner } from "../../src/tools/index.ts"
import { checkRepoPath, createRepoTools, isSecretPath } from "../../src/repo/index.ts"

process.env.MEATFIREWALL_HOME ??= mkdtempSync(path.join(tmpdir(), "mf-1e-"))

const root = mkdtempSync(path.join(tmpdir(), "mf-repo-"))
const dir = path.join(root, "repo")
const ran: string[][] = []

const runner: ToolRunner = {
  resolve: async () => "git",
  reset: () => {},
  async run(_tool, args, opts) {
    ran.push(args)
    const p = Bun.spawnSync(["git", ...args], {
      cwd: opts?.cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    })
    if (p.exitCode !== 0) throw new AppError("internal", "git failed", { exitCode: p.exitCode })
    return { stdout: p.stdout.toString(), stderr: "" }
  },
}

const git = (...args: string[]) =>
  runner.run(
    "git",
    ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd: dir },
  )

let head = ""
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  writeFileSync(path.join(dir, file), text)
}

beforeAll(async () => {
  writeFileSync(path.join(root, "outside.txt"), "OUTSIDE\n")
  mkdirSync(dir)
  await git("init", "-q")
  put("src/a.ts", "const needle = 1\n-e pattern\n")
  put(".env", "needle=SECRET\n")
  put("config/prod.env", "needle=SECRET\n")
  put("keys/server.pem", "needle SECRET\n")
  put("big.txt", "x".repeat(2_100_000))
  put("bin.dat", "a\0b")
  symlinkSync("../outside.txt", path.join(dir, "escape"))
  symlinkSync(root, path.join(dir, "updir"))
  symlinkSync(".env", path.join(dir, "alias"))
  await git("add", "-A", "-f")
  await git("commit", "-qm", "one")
  head = (await git("rev-parse", "HEAD")).stdout.trim()
  // After the PR head: a newer commit, an edited file and an untracked one.
  put("src/a.ts", "const later = 2\n")
  await git("commit", "-qam", "two")
  put("src/a.ts", "const dirty = 3\n")
  put("untracked.txt", "needle UNTRACKED\n")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const github = {
  readFileAt: async (_pr: unknown, _sha: string, p: string) => (p === "src/a.ts" ? "from github\n" : undefined),
} as unknown as GitHub
const make = (over: Partial<Parameters<typeof createRepoTools>[0]> = {}) =>
  createRepoTools({ runner, github, pr: {} as PRKey, headSha: head, directory: dir, ...over })

describe("repo tools", () => {
  test("read the PR head commit, not the working folder or a newer HEAD", async () => {
    const r = await make().run("read_file", { path: "./src//a.ts" })
    expect(r.content).toContain("const needle = 1")
    expect(r.content).toContain(`at PR head ${head.slice(0, 10)}`)
    expect(r.content).not.toContain("dirty")
    expect(r.content).not.toContain("later")
    expect((await make().run("read_file", { path: "src/a.ts", offset: 2, limit: 1 })).content).toContain("2\t-e pattern")
  })

  test("refuse escapes, .git, secrets, symlinks, untracked, binary and huge files", async () => {
    const tools = make()
    for (const p of [
      "../outside.txt",
      "src/../../outside.txt",
      path.join(root, "outside.txt"),
      "~/.ssh/id_rsa",
      "C:/x",
      "a\\..\\b",
      ".git/config",
      "src/.GIT/config",
      ".env",
      "config/prod.env",
      "keys/server.pem",
      "escape",
      "updir/outside.txt",
      "alias",
      "untracked.txt",
      "bin.dat",
      "big.txt",
      "",
      "a\0b",
    ]) {
      const r = await tools.run("read_file", { path: p })
      expect([p, r.isError]).toEqual([p, true])
      expect(r.content).not.toContain("OUTSIDE")
      expect(r.content).not.toContain("SECRET")
    }
  })

  test("grep sees only regular, non-secret files at the head", async () => {
    const tools = make()
    const r = await tools.run("grep", { pattern: "needle|SECRET|OUTSIDE" })
    expect(r.content).toContain("src/a.ts:1: const needle = 1")
    expect(r.content).not.toContain("SECRET")
    expect(r.content).not.toContain("UNTRACKED")
    expect((await tools.run("grep", { pattern: "NEEDLE", ignore_case: true, glob: "src/**" })).content).toContain("src/a.ts:1")
    expect((await tools.run("grep", { pattern: "needle", glob: "docs/**" })).content).toContain("No matches")
    expect((await tools.run("grep", { pattern: "absent_word" })).content).toContain("No matches")
    expect(await tools.run("grep", { pattern: "(" })).toMatchObject({ isError: true })
  })

  test("a search that fails says why and never claims there are no matches", async () => {
    const failing = (error: AppError) =>
      make({
        runner: {
          ...runner,
          run: async (tool, args, opts) => (args.includes("grep") ? Promise.reject(error) : runner.run(tool, args, opts)),
        },
      })
    for (const [error, says] of [
      [new AppError("timeout", "git did not finish within 10 s"), "timed out"],
      [new AppError("internal", "Output of git was larger than 4 MB", { reason: "output_too_large" }), "too many matches"],
      [
        new AppError("internal", `git failed: fatal: ${dir}: bad`, {
          exitCode: 128,
          stderr: `fatal: command line, '(': Unmatched ( in ${dir}`,
        }),
        "Unmatched (",
      ],
    ] as const) {
      const r = await failing(error).run("grep", { pattern: "x" })
      expect(r.isError).toBe(true)
      expect(r.content).toContain(says)
      expect(r.content).not.toContain("No matches")
      expect(r.content).not.toContain(dir)
    }
  })

  test("arguments never become options", async () => {
    ran.length = 0
    const tools = make()
    expect((await tools.run("grep", { pattern: "-e pattern" })).content).toContain("src/a.ts:2")
    const evil = "--open-files-in-pager=touch pwned"
    await tools.run("grep", { pattern: evil })
    await tools.run("glob", { pattern: "--output=pwned" })
    await tools.run("read_file", { path: "--output=pwned" })
    const greps = ran.filter((a) => a.includes("grep"))
    expect(greps.map((a) => a[a.indexOf("-e") + 1])).toEqual(["-e pattern", evil])
    // Model text appears only as the value of -e.
    expect(ran.flatMap((a) => a.filter((x, i) => x.includes("pwned") && a[i - 1] !== "-e"))).toEqual([])
    expect(await Bun.file(path.join(dir, "pwned")).exists()).toBe(false)
  })

  test("glob lists matching files without secrets or links", async () => {
    const r = await make().run("glob", { pattern: "**/*" })
    expect(r.content.split("\n").slice(1).sort()).toEqual(["big.txt", "bin.dat", "src/a.ts"])
  })

  test("without the commit, read_file asks GitHub and search says it is unavailable", async () => {
    for (const tools of [make({ directory: undefined }), make({ headSha: "f".repeat(40) }), make({ directory: path.join(root, "gone") })]) {
      expect((await tools.run("read_file", { path: "src/a.ts" })).content).toContain("from github")
      expect((await tools.run("grep", { pattern: "x" })).content).toContain("unavailable")
      expect((await tools.run("glob", { pattern: "*" })).content).toContain("unavailable")
      expect((await tools.run("read_file", { path: ".env" })).isError).toBe(true)
    }
  })

  test("unparsable or wrongly typed arguments are refused", async () => {
    const tools = make()
    for (const name of ["read_file", "grep", "glob"]) {
      expect((await tools.run(name, { INVALID_JSON: "{oops" })).content).toContain("not valid JSON")
      for (const input of [undefined, null, "src/a.ts", ["x"], { path: 1, pattern: {} }])
        expect((await tools.run(name, input)).isError).toBe(true)
    }
  })

  test("a bad head sha never reaches git", async () => {
    ran.length = 0
    await make({ headSha: "--upload-pack=x" }).run("grep", { pattern: "x" })
    expect(ran).toEqual([])
  })

  test("works with the real tool runner: reads, matches, no matches and a bad pattern", async () => {
    const tools = make({ runner: createToolRunner({ overrides: () => ({ git: Bun.which("git") ?? undefined }) }) })
    expect((await tools.run("read_file", { path: "src/a.ts" })).content).toContain("const needle = 1")
    expect((await tools.run("grep", { pattern: "needle" })).content).toContain("src/a.ts:1: const needle = 1")
    expect((await tools.run("grep", { pattern: "absent_word" })).content).toBe(`No matches at PR head ${head.slice(0, 10)}.`)
    // Git passes on what the system says: "parentheses not balanced" on macOS, "Unmatched (" on Linux.
    const bad = await tools.run("grep", { pattern: "(" })
    expect(bad).toMatchObject({ isError: true, content: expect.stringMatching(/parenthes|unmatched \(/i) })
  })

  test("path and secret rules", () => {
    expect(checkRepoPath("src/credentials.ts").ok).toBe(true)
    for (const p of ["credentials.json", ".env.local", "a/.aws/config", "id_ed25519", "secrets.yaml", ".npmrc", "x.tfstate"])
      expect([p, isSecretPath(p)]).toEqual([p, true])
    for (const p of ["src/env.ts", "keys.ts", "docs/secrets.md", "package.json"]) expect([p, isSecretPath(p)]).toEqual([p, false])
  })
})

test("grep finds files when the PR was opened from a folder inside the repository", async () => {
  const r = await make({ directory: path.join(dir, "config") }).run("grep", { pattern: "needle" })
  expect(r.content).toContain("src/a.ts:1: const needle = 1")
  expect(r.content).not.toContain("SECRET")
})

test("read_file uses single-path ls-tree when tree is not loaded, and grep narrows pathspecs for globs", async () => {
  ran.length = 0
  const tools = make()
  const r = await tools.run("read_file", { path: "src/a.ts" })
  expect(r.content).toContain("const needle = 1")
  const lsTrees = ran.filter((a) => a.includes("ls-tree"))
  expect(lsTrees).toHaveLength(1)
  expect(lsTrees[0]).not.toContain("-r")
  expect(lsTrees[0]!.slice(-2)).toEqual(["--", "src/a.ts"])

  ran.length = 0
  const g = await tools.run("grep", { pattern: "needle", glob: "src/**" })
  expect(g.content).toContain("src/a.ts:1")
  const grepCall = ran.find((a) => a.includes("grep"))!
  expect(grepCall.slice(grepCall.indexOf("--") + 1)).toEqual([":(top,literal)src/a.ts"])
})
