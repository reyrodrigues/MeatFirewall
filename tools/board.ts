#!/usr/bin/env bun
/**
 * The work board in docs/standalone-app-plan.md. Always edits the MAIN checkout's copy,
 * from any worktree, under a lock, so agents cannot overwrite each other.
 *
 *   bun tools/board.ts list
 *   bun tools/board.ts claim 1A claude-1A <branch>
 *   bun tools/board.ts set 1A review "tests green"      (open|claimed|blocked|review|merged)
 *   bun tools/board.ts note 1A claude-1A "Message for the other agents"
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim()
const plan = process.env.BOARD_FILE ?? join(dirname(common), "docs/standalone-app-plan.md")
const lock = `${plan}.lock`
const STATES = ["open", "claimed", "blocked", "review", "merged"]
const clean = (s: string) => s.replace(/[|\r\n]+/g, " ").trim()
const stamp = () => new Date().toLocaleString("sv-SE").slice(0, 16)
const die = (msg: string): never => { throw new Error(msg) }

function edit(fn: (lines: string[]) => string): string {
  const until = Date.now() + 10_000
  for (;;) {
    try { mkdirSync(lock); break } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      if (Date.now() > until) die(`Board is locked. If no one is using it, remove ${lock}`)
      Bun.sleepSync(50)
    }
  }
  try {
    const lines = readFileSync(plan, "utf8").split("\n")
    const msg = fn(lines)
    writeFileSync(`${plan}.tmp`, lines.join("\n"))
    renameSync(`${plan}.tmp`, plan)
    return msg
  } finally { rmdirSync(lock) }
}

const between = (lines: string[], name: string): [number, number] => {
  const a = lines.indexOf(`<!-- ${name}:start -->`), b = lines.indexOf(`<!-- ${name}:end -->`)
  if (a < 0 || b < a) die(`Missing ${name} markers in the plan`)
  return [a + 1, b]
}
// | WP | Work | Folder | Reserved for | State | Agent | Branch | Updated | Result |
function row(lines: string[], wp: string): { i: number; c: string[] } {
  const [a, b] = between(lines, "board")
  for (let i = a; i < b; i++) {
    const c = lines[i]!.split("|").slice(1, -1).map((s) => s.trim())
    if (c[0] === wp) return { i, c }
  }
  return die(`No work package ${wp}`)
}
const put = (lines: string[], i: number, c: string[]) => { lines[i] = `| ${c.join(" | ")} |` }

function main([cmd, wp, ...rest]: string[]): string {
  if (cmd === "list") {
    const lines = readFileSync(plan, "utf8").split("\n")
    return [...lines.slice(...between(lines, "board")), "", ...lines.slice(...between(lines, "log"))].join("\n")
  }
  if (!wp) return die("Usage: board.ts list | claim WP agent branch | set WP state [result] | note WP agent message")
  if (cmd === "claim") {
    const [agent, branch] = rest
    if (!agent || !branch) return die("claim needs an agent and a branch")
    return edit((lines) => {
      const { i, c } = row(lines, wp)
      if (c[4] !== "open") die(`${wp} is ${c[4]} by ${c[5]}. Pick another.`)
      c[4] = "claimed"; c[5] = clean(agent); c[6] = clean(branch); c[7] = stamp()
      put(lines, i, c)
      return `Claimed ${wp}`
    })
  }
  if (cmd === "set") {
    const [state, result] = rest
    if (!state || !STATES.includes(state)) return die(`State must be one of ${STATES.join(", ")}`)
    return edit((lines) => {
      const { i, c } = row(lines, wp)
      c[4] = state; c[7] = stamp()
      if (state === "open") c[5] = c[6] = ""
      if (result) c[8] = clean(result)
      put(lines, i, c)
      return `${wp} is ${state}`
    })
  }
  if (cmd === "note") {
    const [agent, ...msg] = rest
    if (!agent || !msg.length) return die("note needs an agent and a message")
    return edit((lines) => {
      lines.splice(between(lines, "log")[1], 0, `- ${stamp()} · **${wp}** · ${clean(agent)}: ${clean(msg.join(" "))}`)
      return "Noted"
    })
  }
  return die(`Unknown command ${cmd}`)
}

try { console.log(main(process.argv.slice(2))) } catch (err) { console.error((err as Error).message); process.exit(1) }
