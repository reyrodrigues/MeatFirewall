#!/usr/bin/env node
// MeatFirewall hook for Antigravity (Desktop, CLI `agy`, IDE).
//
// Installed as an Antigravity plugin (see install-antigravity-hook.mjs).
// Receives hook events on stdin (camelCase protojson):
//   SessionStart  {conversationId, workspacePaths, transcriptPath, cwd, ...}
//   PostToolUse   {..., toolCall: {id, name, args}, stepIdx, error?}
// and records them in the shared MeatFirewall registry on disk.
//
// Self-contained, zero dependencies, works without an OpenCode server running.
// Always prints `{}` and exits 0 so it never blocks or alters the agent.
//
// Registry layout (must match src/registry.ts):
//   <home>/prs/<owner>-<repo>-<number>.json
//   <home>/sessions/antigravity-<conversationId>.json

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

const HOME = process.env.MEATFIREWALL_HOME || path.join(homedir(), ".local", "share", "meatfirewall")
const PRS = path.join(HOME, "prs")
const SESSIONS = path.join(HOME, "sessions")
const SESSION_MAX_AGE_MS = 14 * 24 * 3600 * 1000
const AGENT = "antigravity"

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

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g

function parsePRUrl(url) {
  const m = url.match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/)
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined
}

/** Tool args arrive as JSON-encoded strings in some builds ("\"ls\""); decode when so. */
function decodeArg(value) {
  if (typeof value !== "string") return value
  const t = value.trim()
  if (t.startsWith('"') || t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t)
    } catch {
      /* raw string */
    }
  }
  return value
}

/** The conversation transcript: payload path when it exists, else the brain/ layout. */
function transcriptFor(event) {
  if (event.transcriptPath && existsSync(event.transcriptPath)) return event.transcriptPath
  const id = event.conversationId
  if (!id) return event.transcriptPath
  for (const dir of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
    const candidate = path.join(homedir(), ".gemini", dir, "brain", id, ".system_generated", "logs", "transcript.jsonl")
    if (existsSync(candidate)) return candidate
  }
  return event.transcriptPath
}

function cwdOf(event) {
  return event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : undefined)
}

function sessionRef(event, now = Date.now()) {
  return {
    agent: AGENT,
    sessionId: event.conversationId,
    transcriptPath: transcriptFor(event),
    cwd: cwdOf(event),
    recordedAt: now,
  }
}

function recordSession(event) {
  if (!event.conversationId) return
  const key = `${AGENT}-${event.conversationId}`.replace(/[^A-Za-z0-9_.-]/g, "_")
  atomicWrite(path.join(SESSIONS, `${key}.json`), sessionRef(event))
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

/**
 * PostToolUse does not include the command's output, so the PR URL comes from
 * `gh pr view` on the current branch, then (fallback) the tail of the transcript.
 */
function resolvePRUrl(event, command) {
  const cwd = cwdOf(event)
  if (cwd) {
    // `--head <branch>` (or -H) creates the PR for that branch, not the checked-out one.
    const head = command.match(/(?:--head|-H)[=\s]+["']?([^\s"']+)/)?.[1]
    try {
      const args = ["pr", "view", ...(head ? [head] : []), "--json", "url", "--jq", ".url"]
      const out = execFileSync("gh", args, { cwd, timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      const url = out.match(PR_URL_RE)?.[0]
      if (url) return url
    } catch {
      /* no PR for this branch */
    }
  }
  // Fallback: the command's own result in the transcript. Only steps at or after
  // this tool call count, so a PR URL mentioned earlier in the conversation is ignored.
  const transcript = transcriptFor(event)
  const fromStep = Number(event.stepIdx)
  if (transcript && Number.isFinite(fromStep)) {
    try {
      for (const line of readFileSync(transcript, "utf8").split("\n").reverse()) {
        if (!line.trim()) continue
        const entry = JSON.parse(line)
        if (Number(entry.step_index) < fromStep) break
        const url = String(entry.content ?? "").match(PR_URL_RE)?.[0]
        if (url) return url
      }
    } catch {
      /* not flushed yet */
    }
  }
  return undefined
}

function registerPR(url, event) {
  const parsed = parsePRUrl(url)
  if (!parsed) return
  const id = `${parsed.owner}-${parsed.repo}-${parsed.number}`
  const file = path.join(PRS, `${id}.json`)
  const now = Date.now()
  const cwd = cwdOf(event)
  const record = readJson(file) ?? {
    id,
    url,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    agent: AGENT,
    directory: cwd,
    sessions: [],
    createdAt: now,
    updatedAt: now,
  }
  if (cwd && !record.directory) record.directory = cwd

  const candidates = []
  if (event.conversationId) candidates.push(sessionRef(event, now))
  if (cwd) candidates.push(...sessionsForCwd(cwd))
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
  const name = event?.hookEventName
  if (name === "SessionStart") {
    recordSession(event)
    return
  }
  if (name !== "PostToolUse") return
  if (event.error) return // the command failed: no PR was created
  const tool = event.toolCall
  if (!tool || tool.name !== "run_command") return
  const command = String(decodeArg(tool.args?.CommandLine) ?? "")
  if (!isPRCreateCommand(command)) return
  recordSession(event)
  const url = resolvePRUrl(event, command)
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
// Antigravity expects a JSON object on stdout.
process.stdout.write("{}\n")
process.exit(0)
