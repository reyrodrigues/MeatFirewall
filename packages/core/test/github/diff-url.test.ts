import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parsePRUrl, splitDiff } from "../../src/github/index.ts"
import { tempDir } from "./fake-gh.ts"

// Every fake `gh` call starts a process; a busy machine can need more than 5 s for a few of them.
setDefaultTimeout(30_000)

/** A diff written by real git in a temp repository, so the header shapes are not our own idea of them. */
function realDiff(quotePath: boolean) {
  const repo = tempDir()
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", `core.quotePath=${quotePath}`, ...args], { cwd: repo, encoding: "utf8", env })
  const put = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  git("init", "-q")
  put("gone.txt", "bye\n")
  put("old name.txt", "1\n2\n3\n4\n5\n6\n")
  put("pure.txt", "unchanged content\n")
  put("run.sh", "echo\n")
  put("headers.md", "-- a/fake\nkeep\n")
  put("x b/y.txt", "a\n")
  put("img.bin", Buffer.from([0, 1, 2]))
  put("café ü.txt", "a\n")
  put("tab\there.txt", "a\n")
  put('q"uote.txt', "a\n")
  git("add", "-A")
  git("commit", "-qm", "1")
  git("rm", "-q", "gone.txt")
  git("mv", "old name.txt", "new näme.txt")
  git("mv", "pure.txt", "moved.txt")
  chmodSync(join(repo, "run.sh"), 0o755)
  put("headers.md", "++ b/fake\nkeep\ndiff --git a/nope b/nope\nrename to nope\n")
  put("x b/y.txt", "b\n")
  put("img.bin", Buffer.from([0, 9, 9]))
  put("café ü.txt", "b\n")
  put("tab\there.txt", "b\n")
  put('q"uote.txt', "b\n")
  put("empty new", "")
  put("new.txt", "hello\n")
  git("add", "-A")
  return git("diff", "--cached", "-M", "--no-ext-diff")
}

describe("splitDiff", () => {
  const expected = ["gone.txt", "new näme.txt", "moved.txt", "run.sh", "headers.md", "x b/y.txt", "img.bin", "café ü.txt", "tab\there.txt", 'q"uote.txt', "empty new", "new.txt"].sort()

  for (const quotePath of [true, false]) {
    test(`keys every kind of change by its new path (core.quotePath=${quotePath})`, () => {
      const full = realDiff(quotePath)
      const files = splitDiff(full)
      expect(Object.keys(files).sort()).toEqual(expected)
      expect(Object.values(files).join("\n")).toBe(full)
      expect(files["headers.md"]).toContain("+diff --git a/nope b/nope")
    })
  }

  test("gives the same text as the plugin for the files the plugin could read", async () => {
    // A computed path keeps the plugin's sources, which are not strict, out of this package's typecheck.
    const plugin = join(import.meta.dir, "../../../../src/github.ts")
    const { splitDiff: pluginSplitDiff } = (await import(plugin)) as { splitDiff: (full: string) => Record<string, string> }
    const full = realDiff(true)
    const ours = splitDiff(full)
    const theirs = pluginSplitDiff(full)
    for (const path of ["gone.txt", "run.sh", "headers.md", "img.bin", "new.txt", "moved.txt"]) expect(ours[path]).toBe(theirs[path]!)
  })

  test("keeps both halves of a type change and survives odd names", () => {
    const one = "diff --git a/l b/l\ndeleted file mode 100644\n--- a/l\n+++ /dev/null\n@@ -1 +0,0 @@\n-x"
    const two = "diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+t"
    expect(splitDiff(`${one}\n${two}`)).toEqual({ l: `${one}\n${two}` })
    expect(Object.keys(splitDiff("diff --git a/__proto__ b/__proto__\nold mode 100644\nnew mode 100755"))).toEqual(["__proto__"])
    expect(splitDiff("")).toEqual({})
  })
})

describe("parsePRUrl", () => {
  test("accepts pull request addresses with the usual suffixes", () => {
    const want = { id: "Octo-re.po-12", url: "https://github.com/Octo/re.po/pull/12", owner: "Octo", repo: "re.po", number: 12 }
    for (const suffix of ["", "/", "/files", "/files#diff-abc", "/commits/0123abc", "/changes", "/checks?check_run_id=1", "?w=1", "#issuecomment-1"])
      expect(parsePRUrl(`  https://github.com/Octo/re.po/pull/12${suffix} `)).toEqual(want)
  })

  test("rejects everything else", () => {
    for (const bad of [
      "http://github.com/o/r/pull/1", "https://www.github.com/o/r/pull/1", "https://github.com.evil.com/o/r/pull/1", "https://evil.com/https://github.com/o/r/pull/1",
      "https://user@github.com/o/r/pull/1", "https://github.com:443/o/r/pull/1", "git@github.com:o/r.git", "github.com/o/r/pull/1",
      "https://github.com/o/r/pull/0", "https://github.com/o/r/pull/-1", "https://github.com/o/r/pull/1e3", "https://github.com/o/r/pull/12abc", "https://github.com/o/r/pull/1234567890",
      "https://github.com/o/../pull/1", "https://github.com/../r/pull/1", "https://github.com/o/%2e%2e/pull/1", "https://github.com/o/r%2Fx/pull/1", "https://github.com/o\\x/r/pull/1",
      "https://github.com/-o/r/pull/1", "https://github.com/o/r/issues/1", "https://github.com/o/r/pull/1/evil", "https://github.com/o/r/pull/1 extra", "",
    ]) expect(() => parsePRUrl(bad), bad).toThrow()
  })
})
