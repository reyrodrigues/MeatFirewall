#!/usr/bin/env node
// Simulate Claude Code hook events against the MeatFirewall hook script.
//
//   node scripts/simulate-hook.mjs session-start --cwd /path/to/repo --session abc
//   node scripts/simulate-hook.mjs pr-create --url https://github.com/o/r/pull/1 --cwd /path/to/repo --session abc
//
// pr-create fabricates a PostToolUse event as if `gh pr create` had printed the URL.

import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const hookScript = path.join(here, "claude-hook.mjs")

const args = process.argv.slice(2)
const mode = args[0]
function flag(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const cwd = flag("cwd", process.cwd())
const sessionId = flag("session", `sim-${Date.now()}`)
const transcript = flag("transcript", path.join(cwd, ".claude", "sim-transcript.jsonl"))

let event
if (mode === "session-start") {
  event = {
    hook_event_name: "SessionStart",
    session_id: sessionId,
    transcript_path: transcript,
    cwd,
    source: "startup",
  }
} else if (mode === "pr-create") {
  const url = flag("url")
  if (!url) {
    console.error("pr-create needs --url <github-pr-url>")
    process.exit(1)
  }
  event = {
    hook_event_name: "PostToolUse",
    session_id: sessionId,
    transcript_path: transcript,
    cwd,
    tool_name: "Bash",
    tool_input: { command: `gh pr create --fill --url-simulated ${url}` },
    tool_response: { stdout: `${url}\n`, stderr: "", interrupted: false },
  }
} else {
  console.error("usage: simulate-hook.mjs <session-start|pr-create> [--cwd dir] [--session id] [--url url] [--transcript file]")
  process.exit(1)
}

const res = spawnSync("node", [hookScript], { input: JSON.stringify(event), encoding: "utf8" })
process.stdout.write(res.stdout ?? "")
process.stderr.write(res.stderr ?? "")
console.log(`event: ${mode} (session ${sessionId})`)
console.log(`registry: ${process.env.MEATFIREWALL_HOME || path.join(process.env.HOME, ".local/share/meatfirewall")}`)
process.exit(res.status ?? 0)