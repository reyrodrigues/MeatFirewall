#!/usr/bin/env node
// Install (or remove) the MeatFirewall plugin for Antigravity.
//
//   node scripts/install-antigravity-hook.mjs           # install / update
//   node scripts/install-antigravity-hook.mjs --remove  # uninstall
//
// Generates a tiny Antigravity plugin (manifest + hooks.json) whose hooks run
// scripts/antigravity-hook.mjs from this repo, validates it, and installs it
// with `agy plugin install`. The plugin only contains hooks: no skills, MCP
// servers or rules.

import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const NAME = "meatfirewall"
const here = path.dirname(fileURLToPath(import.meta.url))
const hookScript = path.join(here, "antigravity-hook.mjs")
const remove = process.argv.includes("--remove")

function agy(args, opts = {}) {
  return execFileSync("agy", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, ...opts })
}

function installed() {
  try {
    return JSON.parse(agy(["plugin", "list", "--json"])).some((p) => p.name === NAME)
  } catch {
    return false
  }
}

try {
  agy(["--help"])
} catch {
  console.error("`agy` (Antigravity CLI) not found on PATH. Install it from Antigravity: Settings → CLI, or run `agy install`.")
  process.exit(1)
}

if (remove) {
  if (!installed()) {
    console.log(`Antigravity plugin "${NAME}" is not installed.`)
    process.exit(0)
  }
  agy(["plugin", "uninstall", NAME])
  console.log(`Removed Antigravity plugin "${NAME}".`)
  process.exit(0)
}

// Hooks run via `sh -c` with a minimal environment: use absolute paths.
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`
const command = `${q(process.execPath)} ${q(hookScript)}`

const stage = mkdtempSync(path.join(tmpdir(), "meatfirewall-agy-"))
try {
  writeFileSync(
    path.join(stage, "plugin.json"),
    JSON.stringify(
      {
        $schema: "https://antigravity.google/schemas/v1/plugin.json",
        name: NAME,
        displayName: "MeatFirewall",
        version: "0.1.0",
        description: "Captures pull requests opened with `gh pr create` and the conversation that produced them, for history-aware PR review in OpenCode.",
        logo: "logo.svg",
        category: "Developer Tools",
        keywords: ["pr", "review", "hooks"],
      },
      null,
      2,
    ) + "\n",
  )
  copyFileSync(path.join(here, "..", "gui", "icons", "logo.svg"), path.join(stage, "logo.svg"))
  writeFileSync(
    path.join(stage, "hooks.json"),
    JSON.stringify(
      {
        "meatfirewall-session": {
          SessionStart: [{ type: "command", command, timeout: 10 }],
        },
        "meatfirewall-pr-capture": {
          PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command, timeout: 20 }] }],
        },
      },
      null,
      2,
    ) + "\n",
  )

  try {
    const report = agy(["plugin", "validate", stage])
    if (report.trim()) console.log(report.trim())
  } catch (err) {
    console.error(`Plugin validation failed:\n${err.stdout ?? ""}${err.stderr ?? err.message}`)
    process.exit(1)
  }

  if (installed()) agy(["plugin", "uninstall", NAME]) // reinstall picks up a moved repo / node path
  const out = agy(["plugin", "install", stage])
  if (out.trim()) console.log(out.trim())
  try {
    agy(["plugin", "enable", NAME])
  } catch {
    /* already enabled */
  }
} finally {
  rmSync(stage, { recursive: true, force: true })
}

console.log(`Installed Antigravity plugin "${NAME}".`)
console.log(`  SessionStart              -> ${hookScript}`)
console.log(`  PostToolUse (run_command) -> ${hookScript}`)
console.log("New Antigravity conversations pick it up; restart running ones (and the CLI) to load the hooks.")
