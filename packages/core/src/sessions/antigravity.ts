import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { FileTouch, SessionRef, TranscriptMessage } from "@meatfirewall/shared"
import { CACHE_VERSION, PROMPT_MAX, RATIONALE_MAX, cachedClip, touchesFromTool, type TouchStore } from "./touches.ts"
import { isSafeSessionId, readTranscriptFile, safeTranscriptPath } from "./paths.ts"
import { toolSummary } from "./transcripts.ts"

/**
 * Antigravity (Desktop, CLI `agy`, IDE) transcripts.
 *
 * Each conversation writes a JSONL log at
 *   ~/.gemini/<app>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 * Subagents (swarm workers) run as separate conversations; the parent link is in
 * ~/.gemini/<app>/conversation_summaries.db (read via bun:sqlite in read-only mode).
 */

export const ANTIGRAVITY_APP_DIRS = ["antigravity", "antigravity-cli", "antigravity-ide"] as const

interface Entry {
  step_index?: number | string
  type?: string
  status?: string
  error?: string
  created_at?: string
  content?: string
  thinking?: string
  tool_calls?: { name?: string; args?: Record<string, unknown> }[]
}

/** Steps that are never a tool result. */
const NOT_RESULT = new Set(["USER_INPUT", "PLANNER_RESPONSE", "SYSTEM_MESSAGE", "CHECKPOINT", "CONVERSATION_HISTORY"])

export function decodeArg(value: unknown): unknown {
  if (typeof value !== "string") return value
  const t = value.trim()
  if (t.startsWith('"') || t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t)
    } catch {
      /* raw */
    }
  }
  if (t === "true") return true
  if (t === "false") return false
  return value
}

function decodeArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args ?? {})) out[k] = decodeArg(v)
  return out
}

/** Transcript for a conversation id: bound strictly to `<brain>/<conversationId>/.system_generated/logs/transcript.jsonl`. */
export function antigravityTranscript(conversationId: string, explicit?: string, homeDir = homedir()): string | undefined {
  if (!isSafeSessionId(conversationId)) return undefined
  const safe = safeTranscriptPath("antigravity", explicit, homeDir, { mustExist: true, sessionId: conversationId })
  if (safe) return safe
  const gemini = path.join(homeDir, ".gemini")
  for (const dir of ANTIGRAVITY_APP_DIRS) {
    const file = path.join(gemini, dir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl")
    const resolved = safeTranscriptPath("antigravity", file, homeDir, { mustExist: true, sessionId: conversationId })
    if (resolved) return resolved
  }
  return undefined
}

async function readEntries(file: string, onRead?: (raw: string) => void): Promise<Entry[]> {
  const raw = await readTranscriptFile(file)
  if (raw === undefined) return []
  onRead?.(raw)
  const out: Entry[] = []
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed && typeof parsed === "object") out.push(parsed as Entry)
    } catch {
      /* partial line while being written */
    }
  }
  return out
}

/** The user's words from a USER_INPUT step (drops the request/metadata envelope). */
function userText(content: string | undefined): string {
  if (!content) return ""
  const req = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)
  const text = req?.[1] ?? content
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim()
}

/** Map one Antigravity tool call onto the shared tool vocabulary for touch extraction. */
function normalizeTool(name: string, a: Record<string, unknown>): { name: string; input: Record<string, unknown> } | undefined {
  switch (name) {
    case "edit_file":
      return { name: "edit", input: { file_path: a.Path, old_string: a.Target, new_string: a.Replacement } }
    case "write_file":
      return { name: "write", input: { file_path: a.Path, content: a.Content } }
    case "replace_file_content":
      return { name: "edit", input: { file_path: a.TargetFile, old_string: a.TargetContent, new_string: a.ReplacementContent } }
    case "multi_replace_file_content": {
      const chunks = Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : []
      return {
        name: "multiedit",
        input: {
          file_path: a.TargetFile,
          edits: chunks.map((c) => {
            const rec = c && typeof c === "object" ? (c as Record<string, unknown>) : undefined
            return { old_string: rec?.TargetContent, new_string: rec?.ReplacementContent }
          }),
        },
      }
    }
    case "write_to_file":
      return { name: "write", input: { file_path: a.TargetFile, content: a.CodeContent } }
    case "run_command":
      return { name: "shell", input: { command: a.CommandLine } }
    default:
      return undefined
  }
}

export interface ParsedAntigravity {
  messages: TranscriptMessage[]
  touches: FileTouch[]
}

/** `[Message] … sender=<id> … content=<text>` system messages (agent-to-agent mail). */
function agentMessage(content: string | undefined): { sender: string; text: string } | undefined {
  if (!content) return undefined
  const m = content.match(/\[Message\][^\n]*?sender=([A-Za-z0-9_-]+)[^\n]*?content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/)
  return m && m[1] && m[2] !== undefined ? { sender: m[1], text: m[2].trim() } : undefined
}

/**
 * One pass over a transcript: normalized messages + file touches (failed calls dropped).
 * For a subagent, `parentId` marks whose `[Message]`s are its instructions (its assignment).
 */
export async function parseAntigravityTranscript(
  file: string,
  subagent?: string,
  parentId?: string,
  onRead?: (raw: string) => void,
): Promise<ParsedAntigravity> {
  const entries = await readEntries(file, onRead)
  const messages: TranscriptMessage[] = []
  const touches: FileTouch[] = []
  const prompt = cachedClip(PROMPT_MAX)
  const rationale = cachedClip(RATIONALE_MAX)
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (!e) continue
    const parsedTs = typeof e.created_at === "string" ? Date.parse(e.created_at) : undefined
    const timestamp = parsedTs !== undefined && !Number.isNaN(parsedTs) ? parsedTs : undefined
    if (e.type === "USER_INPUT") {
      const text = userText(e.content)
      if (text) {
        prompt.set(text)
        messages.push({ role: "user", text, timestamp })
      }
      continue
    }
    if (e.type === "SYSTEM_MESSAGE" && parentId) {
      const msg = agentMessage(e.content)
      if (msg && msg.sender === parentId && msg.text) {
        prompt.set(msg.text)
        messages.push({ role: "user", text: msg.text, timestamp })
      }
      continue
    }
    if (e.type !== "PLANNER_RESPONSE") continue
    const calls = Array.isArray(e.tool_calls) ? e.tool_calls : []
    const text = typeof e.content === "string" ? e.content.trim() : ""
    rationale.set(text || (typeof e.thinking === "string" ? e.thinking.trim() : ""))
    const results = entries.slice(i + 1, i + 1 + calls.length)
    const aligned = results.length === calls.length && results.every((r) => !NOT_RESULT.has(r.type ?? ""))
    const tools: string[] = []
    calls.forEach((call, k) => {
      const name = String(call?.name ?? "")
      const args = decodeArgs(call?.args)
      tools.push(toolSummary(name, args))
      if (aligned && results[k]?.status === "ERROR") return
      const mapped = normalizeTool(name, args)
      if (!mapped) return
      touches.push(
        ...touchesFromTool(mapped.name, mapped.input, {
          timestamp,
          subagent,
          prompt: prompt.get(),
          rationale: rationale.get(),
        }).map((t) => ({ ...t, tool: name })),
      )
    })
    if (!text && tools.length === 0) continue
    messages.push({
      role: "assistant",
      text: text || `(used tools: ${tools.join(", ")})`,
      timestamp,
      tools: tools.length ? tools : undefined,
    })
  }
  return { messages, touches }
}

export interface ChildConversation {
  id: string
  /** Direct parent (the root conversation or another subagent). */
  parentId: string
  title?: string
  agentName?: string
  transcriptPath: string
}

const SAFE_ID = /^[A-Za-z0-9_-]{8,80}$/

interface ChildRow {
  id: string | null
  parent: string | null
  title: string | null
  agentName: string | null
}

/**
 * Subagent conversations spawned (transitively) by a conversation, from each
 * app's conversation_summaries.db (opened read-only via bun:sqlite).
 */
export function antigravityChildren(conversationId: string, homeDir = homedir()): ChildConversation[] {
  if (!SAFE_ID.test(conversationId)) return []
  const out = new Map<string, ChildConversation>()
  const gemini = path.join(homeDir, ".gemini")
  const queryWithParents = `
    WITH RECURSIVE kids(id, parent, depth) AS (
      SELECT conversation_id, parent_conversation_id, 1 FROM conversation_summaries WHERE parent_conversation_id = $id
      UNION SELECT conversation_id, parent_id, 1 FROM conversation_parents WHERE parent_id = $id
      UNION SELECT s.conversation_id, s.parent_conversation_id, k.depth + 1 FROM conversation_summaries s JOIN kids k ON s.parent_conversation_id = k.id WHERE k.depth < 8
      UNION SELECT p.conversation_id, p.parent_id, k.depth + 1 FROM conversation_parents p JOIN kids k ON p.parent_id = k.id WHERE k.depth < 8
    )
    SELECT k.id AS id, MIN(k.parent) AS parent, s.title AS title, s.agent_name AS agentName
    FROM kids k LEFT JOIN conversation_summaries s ON s.conversation_id = k.id GROUP BY k.id;`
  const querySummariesOnly = `
    WITH RECURSIVE kids(id, parent, depth) AS (
      SELECT conversation_id, parent_conversation_id, 1 FROM conversation_summaries WHERE parent_conversation_id = $id
      UNION SELECT s.conversation_id, s.parent_conversation_id, k.depth + 1 FROM conversation_summaries s JOIN kids k ON s.parent_conversation_id = k.id WHERE k.depth < 8
    )
    SELECT k.id AS id, MIN(k.parent) AS parent, s.title AS title, s.agent_name AS agentName
    FROM kids k LEFT JOIN conversation_summaries s ON s.conversation_id = k.id GROUP BY k.id;`

  for (const dir of ANTIGRAVITY_APP_DIRS) {
    const dbPath = path.join(gemini, dir, "conversation_summaries.db")
    if (!existsSync(dbPath)) continue
    let db: Database | undefined
    try {
      db = new Database(dbPath, { readonly: true })
      let rows: ChildRow[]
      try {
        rows = db.query<ChildRow, { $id: string }>(queryWithParents).all({ $id: conversationId })
      } catch {
        rows = db.query<ChildRow, { $id: string }>(querySummariesOnly).all({ $id: conversationId })
      }
      for (const row of rows) {
        if (!row.id || row.id === conversationId || out.has(row.id)) continue
        const transcriptPath = antigravityTranscript(row.id, undefined, homeDir)
        if (transcriptPath) {
          out.set(row.id, {
            id: row.id,
            parentId: row.parent || conversationId,
            title: row.title || undefined,
            agentName: row.agentName || undefined,
            transcriptPath,
          })
        }
      }
    } catch {
      /* db missing, locked, or schema mismatch */
    } finally {
      db?.close()
    }
  }
  return [...out.values()]
}

async function signature(files: string[]): Promise<string> {
  const parts: string[] = []
  for (const f of files) {
    try {
      const s = await stat(f)
      parts.push(`${path.basename(path.dirname(path.dirname(path.dirname(f))))}:${s.size}:${Math.floor(s.mtimeMs)}`)
    } catch {
      /* gone */
    }
  }
  return parts.join("|")
}

/** Messages of the main conversation (subagent transcripts are not part of the digest). */
export async function antigravityMessages(
  ref: SessionRef,
  homeDir = homedir(),
  parseMain: (file: string) => Promise<ParsedAntigravity> = parseAntigravityTranscript,
): Promise<TranscriptMessage[]> {
  const file = antigravityTranscript(ref.sessionId, ref.transcriptPath, homeDir)
  return file ? (await parseMain(file)).messages : []
}

/** Cached file touches for a conversation and all its subagent conversations. */
export async function antigravityTouches(
  ref: SessionRef,
  store?: TouchStore,
  homeDir = homedir(),
  opts?: { parseMain?: (file: string) => Promise<ParsedAntigravity>; onMainRead?: (raw: string) => void },
): Promise<FileTouch[]> {
  const main = antigravityTranscript(ref.sessionId, ref.transcriptPath, homeDir)
  if (!main) return []
  const children = antigravityChildren(ref.sessionId, homeDir)
  const sig = `v${CACHE_VERSION}|${await signature([main, ...children.map((c) => c.transcriptPath)])}`
  const cached = store?.getTouches(ref)
  if (cached && cached.sig === sig) return cached.touches
  const parseMain = opts?.parseMain ?? ((f: string) => parseAntigravityTranscript(f, undefined, undefined, opts?.onMainRead))
  const touches = [...(await parseMain(main)).touches]
  for (const child of children) {
    const name = child.agentName ? `@${child.agentName}` : child.title ? `"${child.title.slice(0, 60)}"` : ""
    const label = name ? `${name} (${child.id.slice(0, 8)})` : child.id
    touches.push(...(await parseAntigravityTranscript(child.transcriptPath, label, child.parentId)).touches)
  }
  touches.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  try {
    store?.putTouches(ref, { sig, touches })
  } catch {
    /* cache write failure is non-fatal */
  }
  return touches
}
