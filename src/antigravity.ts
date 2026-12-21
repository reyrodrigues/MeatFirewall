import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { readCachedTouches, writeCachedTouches } from "./registry.ts"
import { CACHE_VERSION, PROMPT_MAX, RATIONALE_MAX, clip, touchesFromTool } from "./touches.ts"
import { toolSummary } from "./transcripts.ts"
import type { FileTouch, SessionRef, TranscriptMessage } from "./types.ts"

/**
 * Antigravity (Desktop, CLI `agy`, IDE) transcripts.
 *
 * Each conversation writes a JSONL log at
 *   ~/.gemini/<app>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 * with entries like
 *   {step_index, type: USER_INPUT|PLANNER_RESPONSE|GENERIC|…, status, error?, content?, thinking?, tool_calls?: [{name, args}]}
 * Tool results are the steps right after a PLANNER_RESPONSE, one per tool call,
 * in order (status "ERROR" when the call failed). Tool arg values are
 * JSON-encoded strings in current builds ("\"ls -la\""), decoded here.
 *
 * Subagents (swarm workers) run as separate conversations; the parent link is in
 * ~/.gemini/<app>/conversation_summaries.db. Their edits are attributed to the
 * parent conversation as subagent touches.
 */

const exec = promisify(execFile)
const APP_DIRS = ["antigravity", "antigravity-cli", "antigravity-ide"]
const gemini = () => path.join(homedir(), ".gemini")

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

function decodeArgs(args: Record<string, unknown> | undefined): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(args ?? {})) out[k] = decodeArg(v)
  return out
}

/** Transcript for a conversation id: an explicit path that exists, else the brain/ layout. */
export function antigravityTranscript(conversationId: string, explicit?: string): string | undefined {
  if (explicit && existsSync(explicit)) return explicit
  for (const dir of APP_DIRS) {
    const file = path.join(gemini(), dir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl")
    if (existsSync(file)) return file
  }
  return undefined
}

async function readEntries(file: string): Promise<Entry[]> {
  let raw: string
  try {
    raw = await readFile(file, "utf8")
  } catch {
    return []
  }
  const out: Entry[] = []
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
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
  const text = req ? req[1] : content
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim()
}

/** Map one Antigravity tool call onto the shared tool vocabulary for touch extraction. */
function normalizeTool(name: string, a: Record<string, any>): { name: string; input: Record<string, unknown> } | undefined {
  switch (name) {
    case "edit_file":
      return { name: "edit", input: { file_path: a.Path, old_string: a.Target, new_string: a.Replacement } }
    case "write_file":
      return { name: "write", input: { file_path: a.Path, content: a.Content } }
    case "replace_file_content":
      return { name: "edit", input: { file_path: a.TargetFile, old_string: a.TargetContent, new_string: a.ReplacementContent } }
    case "multi_replace_file_content": {
      const chunks: any[] = Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : []
      return {
        name: "multiedit",
        input: { file_path: a.TargetFile, edits: chunks.map((c) => ({ old_string: c?.TargetContent, new_string: c?.ReplacementContent })) },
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

interface Parsed {
  messages: TranscriptMessage[]
  touches: FileTouch[]
}

/** `[Message] … sender=<id> … content=<text>` system messages (agent-to-agent mail). */
function agentMessage(content: string | undefined): { sender: string; text: string } | undefined {
  if (!content) return undefined
  const m = content.match(/\[Message\][^\n]*?sender=([A-Za-z0-9_-]+)[^\n]*?content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/)
  return m ? { sender: m[1], text: m[2].trim() } : undefined
}

/**
 * One pass over a transcript: normalized messages + file touches (failed calls dropped).
 * For a subagent, `parentId` marks whose `[Message]`s are its instructions (its assignment).
 */
export async function parseAntigravityTranscript(file: string, subagent?: string, parentId?: string): Promise<Parsed> {
  const entries = await readEntries(file)
  const messages: TranscriptMessage[] = []
  const touches: FileTouch[] = []
  let prompt: string | undefined
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const timestamp = e.created_at ? Date.parse(e.created_at) : undefined
    if (e.type === "USER_INPUT") {
      const text = userText(e.content)
      if (text) {
        prompt = text
        messages.push({ role: "user", text, timestamp })
      }
      continue
    }
    if (e.type === "SYSTEM_MESSAGE" && parentId) {
      const msg = agentMessage(e.content)
      if (msg && msg.sender === parentId && msg.text) {
        prompt = msg.text
        messages.push({ role: "user", text: msg.text, timestamp })
      }
      continue
    }
    if (e.type !== "PLANNER_RESPONSE") continue
    const calls = e.tool_calls ?? []
    const text = typeof e.content === "string" ? e.content.trim() : ""
    const rationale = text || (typeof e.thinking === "string" ? e.thinking.trim() : "")
    // Results follow in order, one step per call; misaligned (interrupted) turns are kept as-is.
    const results = entries.slice(i + 1, i + 1 + calls.length)
    const aligned = results.length === calls.length && results.every((r) => !NOT_RESULT.has(r.type ?? ""))
    const tools: string[] = []
    calls.forEach((call, k) => {
      const name = String(call.name ?? "")
      const args = decodeArgs(call.args)
      tools.push(toolSummary(name, args))
      if (aligned && results[k].status === "ERROR") return
      const mapped = normalizeTool(name, args)
      if (!mapped) return
      touches.push(
        ...touchesFromTool(mapped.name, mapped.input, {
          timestamp,
          subagent,
          prompt: clip(prompt, PROMPT_MAX),
          rationale: clip(rationale, RATIONALE_MAX),
        }).map((t) => ({ ...t, tool: name })),
      )
    })
    if (!text && tools.length === 0) continue
    messages.push({ role: "assistant", text: text || `(used tools: ${tools.join(", ")})`, timestamp, tools: tools.length ? tools : undefined })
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

/**
 * Subagent conversations spawned (transitively) by a conversation, from each
 * app's conversation_summaries.db. Uses the sqlite3 CLI (read-only); returns []
 * when it is unavailable.
 */
export async function antigravityChildren(conversationId: string): Promise<ChildConversation[]> {
  if (!SAFE_ID.test(conversationId)) return []
  const out = new Map<string, ChildConversation>()
  for (const dir of APP_DIRS) {
    const db = path.join(gemini(), dir, "conversation_summaries.db")
    if (!existsSync(db)) continue
    const query = `
      WITH RECURSIVE kids(id, parent, depth) AS (
        SELECT conversation_id, parent_conversation_id, 1 FROM conversation_summaries WHERE parent_conversation_id = '${conversationId}'
        UNION SELECT conversation_id, parent_id, 1 FROM conversation_parents WHERE parent_id = '${conversationId}'
        UNION SELECT s.conversation_id, s.parent_conversation_id, k.depth + 1 FROM conversation_summaries s JOIN kids k ON s.parent_conversation_id = k.id WHERE k.depth < 8
        UNION SELECT p.conversation_id, p.parent_id, k.depth + 1 FROM conversation_parents p JOIN kids k ON p.parent_id = k.id WHERE k.depth < 8
      )
      SELECT k.id AS id, MIN(k.parent) AS parent, s.title AS title, s.agent_name AS agentName
      FROM kids k LEFT JOIN conversation_summaries s ON s.conversation_id = k.id GROUP BY k.id;`
    try {
      // Read-only URI form: the plain path + -readonly fails to open while Antigravity holds the WAL.
      const uri = `file:${encodeURI(db)}?mode=ro`
      const { stdout } = await exec("sqlite3", ["-readonly", "-json", uri, query], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
      const rows = stdout.trim() ? (JSON.parse(stdout) as { id: string; parent?: string; title?: string; agentName?: string }[]) : []
      for (const row of rows) {
        if (!row.id || row.id === conversationId || out.has(row.id)) continue
        const transcriptPath = antigravityTranscript(row.id)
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
      /* sqlite3 missing or db locked */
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
export async function antigravityMessages(ref: SessionRef): Promise<TranscriptMessage[]> {
  const file = antigravityTranscript(ref.sessionId, ref.transcriptPath)
  return file ? (await parseAntigravityTranscript(file)).messages : []
}

/** Cached file touches for a conversation and all its subagent conversations. */
export async function antigravityTouches(ref: SessionRef): Promise<FileTouch[]> {
  const main = antigravityTranscript(ref.sessionId, ref.transcriptPath)
  if (!main) return []
  const children = await antigravityChildren(ref.sessionId)
  const sig = `v${CACHE_VERSION}|${await signature([main, ...children.map((c) => c.transcriptPath)])}`
  const cached = await readCachedTouches(ref)
  if (cached && cached.sig === sig) return cached.touches
  const touches = [...(await parseAntigravityTranscript(main)).touches]
  for (const child of children) {
    const name = child.agentName ? `@${child.agentName}` : child.title ? `"${child.title.slice(0, 60)}"` : ""
    const label = name ? `${name} (${child.id.slice(0, 8)})` : child.id
    touches.push(...(await parseAntigravityTranscript(child.transcriptPath, label, child.parentId)).touches)
  }
  touches.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  await writeCachedTouches(ref, { sig, touches }).catch(() => {})
  return touches
}
