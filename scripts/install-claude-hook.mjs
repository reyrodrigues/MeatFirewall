#!/usr/bin/env node
// Install (or remove) the MeatFirewall hooks in ~/.claude/settings.json.
// Preserves all unrelated settings and existing hooks.
//
//   node scripts/install-claude-hook.mjs           # install
//   node scripts/install-claude-hook.mjs --remove  # uninstall

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const hookScript = path.join(here, "claude-hook.mjs")
const settingsFile = path.join(homedir(), ".claude", "settings.json")
const remove = process.argv.includes("--remove")

let settings = {}
try {
  settings = JSON.parse(readFileSync(settingsFile, "utf8"))
} catch {
  /* fresh settings */
}
settings.hooks ??= {}

const isOurs = (handler) =>
  handler?.type === "command" && Array.isArray(handler.args) && handler.args.some((a) => typeof a === "string" && a.endsWith("claude-hook.mjs"))

function stripOurs(groups) {
  if (!Array.isArray(groups)) return []
  return groups
    .map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((h) => !isOurs(h)) }))
    .filter((group) => group.hooks.length > 0)
}

settings.hooks.PostToolUse = stripOurs(settings.hooks.PostToolUse)
settings.hooks.SessionStart = stripOurs(settings.hooks.SessionStart)

if (!remove) {
  settings.hooks.PostToolUse.push({
    matcher: "Bash",
    hooks: [
      {
        type: "command",
        // No `if: "Bash(gh *)"` filter: it only matches commands that *start* with gh,
        // and agents usually chain (`cd repo && gh pr create …`). The script filters itself.
        command: "node",
        args: [hookScript],
        async: true,
        timeout: 20,
        statusMessage: "MeatFirewall: capturing PR",
      },
    ],
  })
  settings.hooks.SessionStart.push({
    hooks: [
      {
        type: "command",
        command: "node",
        args: [hookScript],
        async: true,
        timeout: 10,
      },
    ],
  })
}

if (Object.keys(settings.hooks.PostToolUse).length === 0) delete settings.hooks.PostToolUse
if (Object.keys(settings.hooks.SessionStart).length === 0) delete settings.hooks.SessionStart
if (Object.keys(settings.hooks).length === 0) delete settings.hooks

mkdirSync(path.dirname(settingsFile), { recursive: true })
writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + "\n")
console.log(remove ? `Removed MeatFirewall hooks from ${settingsFile}` : `Installed MeatFirewall hooks into ${settingsFile}`)
if (!remove) {
  console.log(`  PostToolUse (Bash)          -> ${hookScript}`)
  console.log(`  SessionStart               -> ${hookScript}`)
  console.log("Restart Claude Code sessions to pick up the new hooks.")
}