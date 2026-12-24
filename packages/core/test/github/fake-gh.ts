/** A `gh` stand-in generated in a temp folder. It records every call and answers from rules. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createToolRunner } from "../../src/tools/index.ts"

export interface Rule {
  /** Substring of the arguments joined with spaces, followed by the input. */
  match: string
  stdout?: string
  stderr?: string
  code?: number
  sleepMs?: number
  /** Answer only this many times. */
  times?: number
}
export interface Call {
  args: string[]
  stdin: string
  cwd: string
}

const SCRIPT = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
const dir = process.argv[2], args = process.argv.slice(3), line = args.join(" ")
const stdin = args.includes("--input") ? await Bun.stdin.text() : ""
appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, stdin, cwd: process.cwd() }) + "\\n")
const rules = JSON.parse(readFileSync(dir + "/rules.json", "utf8"))
const rule = rules.find((r) => (line + " " + stdin).includes(r.match) && r.times !== 0)
if (!rule) { process.stderr.write("fake gh: no rule for " + line); process.exit(99) }
if (rule.times !== undefined) { rule.times--; writeFileSync(dir + "/rules.json", JSON.stringify(rules)) }
if (rule.sleepMs) await Bun.sleep(rule.sleepMs)
process.stdout.write(rule.stdout ?? "")
process.stderr.write(rule.stderr ?? "")
process.exitCode = rule.code ?? 0
`

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "mf-1b-"))
}
export function script(path: string, body: string): string {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
  return path
}

export function fakeGh() {
  const dir = tempDir()
  const home = join(dir, "home")
  mkdirSync(home)
  process.env.MEATFIREWALL_HOME = join(dir, "mf")
  writeFileSync(join(dir, "fake.ts"), SCRIPT)
  writeFileSync(join(dir, "rules.json"), "[]")
  writeFileSync(join(dir, "calls.jsonl"), "")
  const gh = script(join(dir, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake.ts")}" "${dir}" "$@"\n`)
  const tools = createToolRunner({
    overrides: () => ({ gh }),
    home,
    env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: "/bin/sh" },
    wellKnownDirs: [],
  })
  return {
    dir,
    home,
    gh,
    tools,
    rules(...rules: Rule[]) {
      writeFileSync(join(dir, "rules.json"), JSON.stringify(rules))
    },
    calls: (): Call[] =>
      readFileSync(join(dir, "calls.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Call),
    reset() {
      writeFileSync(join(dir, "calls.jsonl"), "")
    },
  }
}
