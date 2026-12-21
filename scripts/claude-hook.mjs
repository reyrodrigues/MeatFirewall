#!/usr/bin/env node
// MeatFirewall hook for Claude Code.
//
// Receives Claude Code hook events on stdin (SessionStart, PostToolUse) and
// records them in the shared MeatFirewall registry on disk. Self-contained:
// no dependencies, works even when no OpenCode server is running. Always
// exits 0 so it never blocks the agent.
//
// Registry layout (must match src/registry.ts):
//   <home>/prs/<owner>-<repo>-<number>.json
//   <home>/sessions/claude-code-<sessionId>.json

import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const HOME = process.env.MEATFIREWALL_HOME || path.join(homedir(), ".local", "share", "meatfirewall")
const PRS = path.join(HOME, "prs")
const SESSIONS = path.join(HOME, "sessions")
const SESSION_MAX_AGE_MS = 14 * 24 * 3600 * 1000

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function atomicWrite(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, file)
}

function extractPRUrl(text) {
  const m = String(text ?? "").match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/)
  return m?.[0]
}

function parsePRUrl(url) {
  const m = url.match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/)
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined
}

function responseText(toolResponse) {
  if (typeof toolResponse === "string") return toolResponse
  if (toolResponse && typeof toolResponse === "object") {
    return [toolResponse.stdout, toolResponse.stderr, toolResponse.output].filter((x) => typeof x === "string").join("\n")
  }
  return ""
}

function recordSession(event) {
  if (!event.session_id) return
  const ref = {
    agent: "claude-code",
    sessionId: event.session_id,
    transcriptPath: event.transcript_path,
    cwd: event.cwd,
    recordedAt: Date.now(),
  }
  const key = `claude-code-${event.session_id}`.replace(/[^A-Za-z0-9_.-]/g, "_")
  atomicWrite(path.join(SESSIONS, `${key}.json`), ref)
}

function sessionsForCwd(cwd) {
  let names = []
  try {
    names = readdirSync(SESSIONS)
  } catch {
    return []
  }
  const cutoff = Date.now() - SESSION_MAX_AGE_MS
  const out = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const ref = readJson(path.join(SESSIONS, name))
    if (ref?.cwd === cwd && ref.recordedAt >= cutoff) out.push(ref)
  }
  return out
}

function registerPR(url, event) {
  const parsed = parsePRUrl(url)
  if (!parsed) return
  const id = `${parsed.owner}-${parsed.repo}-${parsed.number}`
  const file = path.join(PRS, `${id}.json`)
  const now = Date.now()
  const record = readJson(file) ?? {
    id,
    url,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    agent: "claude-code",
    directory: event.cwd,
    sessions: [],
    createdAt: now,
    updatedAt: now,
  }
  if (event.cwd && !record.directory) record.directory = event.cwd

  const candidates = []
  if (event.session_id) {
    candidates.push({
      agent: "claude-code",
      sessionId: event.session_id,
      transcriptPath: event.transcript_path,
      cwd: event.cwd,
      recordedAt: now,
    })
  }
  if (event.cwd) candidates.push(...sessionsForCwd(event.cwd))
  for (const ref of candidates) {
    const found = record.sessions.find((s) => s.agent === ref.agent && s.sessionId === ref.sessionId)
    if (found) {
      if (ref.transcriptPath) found.transcriptPath = ref.transcriptPath
      found.recordedAt = Math.max(found.recordedAt, ref.recordedAt)
    } else {
      record.sessions.push(ref)
    }
  }
  record.updatedAt = now
  atomicWrite(file, record)
  process.stderr.write(`[meatfirewall] captured ${id}\n`)
}

// A real `gh pr create` invocation: chained commands count, mentions (heredoc
// bodies, echo, quoted strings) do not. Must match isPRCreateCommand in src/detect.ts.
function shellSegments(text) {
  const segments = []
  let current = ""
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote === '"') {
        current += ch + (text[i + 1] ?? "")
        i++
      } else {
        if (ch === quote) quote = null
        current += ch
      }
      continue
    }
    if (ch === "\\") {
      current += ch + (text[i + 1] ?? "")
      i++
    } else if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === "\n" || ch === ";" || ch === "|" || (ch === "&" && text[i + 1] === "&")) {
      segments.push(current)
      current = ""
      if ((ch === "&" || ch === "|") && text[i + 1] === ch) i++
    } else {
      current += ch
    }
  }
  segments.push(current)
  return segments
}

function isPRCreateCommand(command) {
  const withoutHeredocs = String(command).replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, "<<$2$3")
  return shellSegments(withoutHeredocs).some((seg) =>
    /^[\s({]*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:command\s+|exec\s+)?gh\s+pr\s+create\b/.test(seg),
  )
}

function main() {
  let event
  try {
    event = JSON.parse(readFileSync(0, "utf8"))
  } catch {
    return
  }
  const name = event?.hook_event_name
  if (name === "SessionStart") {
    recordSession(event)
    return
  }
  if (name !== "PostToolUse") return
  const command = event?.tool_input?.command ?? ""
  if (!isPRCreateCommand(command)) return

  let url = extractPRUrl(responseText(event.tool_response))
  if (!url && event.cwd) {
    // `gh pr create --web` prints no URL; resolve the current branch's PR.
    try {
      const out = execFileSync("gh", ["pr", "view", "--json", "url", "--jq", ".url"], {
        cwd: event.cwd,
        timeout: 15000,
        encoding: "utf8",
      })
      url = extractPRUrl(out)
    } catch {
      /* no PR for this branch */
    }
  }
  if (url) registerPR(url, event)
}

try {
  main()
} catch (err) {
  try {
    process.stderr.write(`[meatfirewall] hook error: ${err?.message ?? err}\n`)
  } catch {
    /* ignore */
  }
}
process.exit(0)