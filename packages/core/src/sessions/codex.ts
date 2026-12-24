import { createReadStream } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createZstdDecompress } from "node:zlib"
import type { FileTouch, SessionRef, TranscriptMessage } from "@meatfirewall/shared"
import { mapConcurrent } from "../server/async.ts"
import { codexRolloutName, readTranscriptFile, safeTranscriptPath, transcriptRoots } from "./paths.ts"
import { CACHE_VERSION, CHANGE_MAX, PROMPT_MAX, RATIONALE_MAX, cachedClip, clip, touchesFromTool, type TouchStore } from "./touches.ts"
import { toolSummary } from "./transcripts.ts"

/**
 * Codex (CLI, desktop app, IDE extension) transcripts, called rollouts.
 *
 * Each thread writes ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl, under the day it
 * began. Archiving moves it to ~/.codex/archived_sessions, a week without use compresses it to
 * .jsonl.zst, and reverting the thread starts another file with the same thread id. So a session is
 * always looked up by its id, never by a remembered path.
 *
 * Subagents are threads of their own, whose first line names the parent.
 */

type Json = Record<string, unknown>
const object = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {})
const string = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

const MAX_FIRST_LINE = 1024 * 1024

export interface CodexMeta {
  cwd?: string
  branch?: string
  repositoryUrl?: string
  /** Set for a subagent only. */
  parentId?: string
  subagent?: string
}

interface Rollout {
  file: string
  name: string
  threadId: string
}

/** Every rollout on disk, oldest first. */
async function listRollouts(homeDir: string): Promise<Rollout[]> {
  const found = new Map<string, Rollout>()
  for (const root of transcriptRoots("codex", homeDir)) {
    let names: string[] = []
    try {
      names = await readdir(root, { recursive: true })
    } catch {
      continue
    }
    for (const relative of names) {
      const parsed = codexRolloutName(relative)
      if (!parsed) continue
      const file = path.join(root, relative)
      // Both forms exist for a moment while Codex compresses one.
      if (!found.has(parsed.name) || !file.endsWith(".zst")) found.set(parsed.name, { file, ...parsed })
    }
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
}

async function firstLine(file: string): Promise<string | undefined> {
  const source = createReadStream(file)
  const stream = file.endsWith(".zst") ? source.pipe(createZstdDecompress()) : source
  if (stream !== source) source.on("error", (err) => stream.destroy(err))
  const parts: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of stream) {
      const bytes = chunk as Buffer
      const end = bytes.indexOf(10)
      parts.push(end < 0 ? bytes : bytes.subarray(0, end))
      size += bytes.length
      if (end >= 0) return Buffer.concat(parts).toString("utf8")
      if (size > MAX_FIRST_LINE) return undefined
    }
  } catch {
    /* gone or unreadable */
  } finally {
    source.destroy()
    stream.destroy()
  }
  return undefined
}

/** A rollout's first line never changes, and finding subagents needs that of many files. */
const metas = new Map<string, CodexMeta>()

async function readMeta({ file }: Rollout): Promise<CodexMeta | undefined> {
  const key = file.replace(/\.zst$/, "")
  const hit = metas.get(key)
  if (hit) return hit
  let line: Json
  try {
    line = object(JSON.parse((await firstLine(file)) ?? ""))
  } catch {
    return undefined
  }
  if (line.type !== "session_meta") return undefined
  const p = object(line.payload)
  const git = object(p.git)
  const source = object(p.source).subagent
  const spawn = object(object(source).thread_spawn)
  const isSubagent = Boolean(source) || p.thread_source === "subagent"
  const parentId = isSubagent ? (string(p.parent_thread_id) ?? string(spawn.parent_thread_id)) : undefined
  const meta: CodexMeta = {
    cwd: string(p.cwd),
    branch: string(git.branch),
    repositoryUrl: string(git.repository_url),
    parentId,
    subagent: isSubagent
      ? (string(p.agent_nickname) ?? string(spawn.agent_nickname) ?? string(p.agent_role) ?? string(spawn.agent_role) ?? "subagent")
      : undefined,
  }
  metas.set(key, meta)
  return meta
}

export interface CodexThread extends CodexMeta {
  id: string
  /** The newest rollout of the thread. */
  file: string
  mtime: number
}

/** Threads used since `cutoff`, without subagents: those count towards the thread that started them. */
export async function recentCodexThreads(cutoff: number, homeDir = homedir()): Promise<CodexThread[]> {
  const found = await mapConcurrent(await listRollouts(homeDir), 8, async (rollout): Promise<CodexThread | undefined> => {
    try {
      const { mtimeMs } = await stat(rollout.file)
      if (mtimeMs < cutoff) return undefined
      const meta = await readMeta(rollout)
      return meta && !meta.subagent ? { ...meta, id: rollout.threadId, file: rollout.file, mtime: mtimeMs } : undefined
    } catch {
      return undefined
    }
  })
  const threads = new Map<string, CodexThread>()
  for (const t of found) if (t) threads.set(t.id, t)
  return [...threads.values()]
}

interface Part {
  file: string
  subagent?: string
}

const safe = (r: Rollout, homeDir: string) => safeTranscriptPath("codex", r.file, homeDir, { mustExist: true, sessionId: r.threadId })

/** The thread's own rollouts, oldest first. */
export async function codexFiles(threadId: string, homeDir = homedir()): Promise<string[]> {
  const own = (await listRollouts(homeDir)).filter((r) => r.threadId === threadId)
  return own.flatMap((r) => safe(r, homeDir) ?? [])
}

/** The thread's own rollouts, then those of its subagents, and theirs. */
async function withSubagents(threadId: string, homeDir: string): Promise<Part[]> {
  const all = await listRollouts(homeDir)
  // Thread ids begin with their time of creation, and a subagent is younger than its parent.
  const younger = all.filter((r) => r.threadId > threadId)
  const candidates = await mapConcurrent(younger, 8, async (rollout) => ({ rollout, meta: await readMeta(rollout) }))
  const family = new Set([threadId])
  const children: Part[] = []
  // Ascending by id, a parent always comes before its own subagents.
  for (const { rollout, meta } of candidates.sort((a, b) => (a.rollout.threadId < b.rollout.threadId ? -1 : 1))) {
    if (!meta?.parentId || !family.has(meta.parentId)) continue
    family.add(rollout.threadId)
    const file = safe(rollout, homeDir)
    if (file) children.push({ file, subagent: `${meta.subagent} (${rollout.threadId.slice(-8)})` })
  }
  const own = all.filter((r) => r.threadId === threadId).flatMap((r) => safe(r, homeDir) ?? [])
  return [...own.map((file) => ({ file })), ...children]
}

/** Codex writes some paths as file: addresses. */
function localPath(value: unknown): string | undefined {
  const text = string(value)
  if (!text?.startsWith("file:")) return text
  try {
    return fileURLToPath(text)
  } catch {
    return undefined
  }
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content.trim()
    : (Array.isArray(content) ? content : []).flatMap((part) => string(object(part).text)?.trim() || []).join("\n\n")

/** `["/bin/zsh", "-lc", "make"]` → `make` */
function commandText(command: unknown): string {
  if (typeof command === "string") return command
  const words = (Array.isArray(command) ? command : []).filter((w): w is string => typeof w === "string")
  return words.length === 3 && /^-\w*c(?:ommand)?$/i.test(words[1]!) ? words[2]! : words.join(" ")
}

/** The changed lines of a unified diff, in the form of the other agents' edits. */
const changedLines = (diff: string): string =>
  diff
    .split("\n")
    .flatMap((l) => (l.startsWith("@@") ? ["…"] : /^[+-]/.test(l) ? [`${l[0]} ${l.slice(1)}`] : []))
    .join("\n")
    .replace(/^…\n/, "")

type Base = Omit<FileTouch, "path" | "op" | "tool">

/** `changes` maps each path to {type: add | delete | update, …}. */
function patchTouches(changes: unknown, base: Base): FileTouch[] {
  const tool = "apply_patch"
  return Object.entries(object(changes)).flatMap(([key, value]): FileTouch[] => {
    const file = localPath(key)
    const change = object(value)
    if (!file) return []
    if (change.type === "add") {
      return touchesFromTool("write", { file_path: file, content: change.content }, base).map((t) => ({ ...t, tool }))
    }
    if (change.type === "delete") return [{ ...base, path: file, op: "delete", tool }]
    if (change.type !== "update") return []
    const text = clip(changedLines(string(change.unified_diff) ?? ""), CHANGE_MAX)
    const moved = localPath(change.move_path)
    return [
      { ...base, path: file, op: "edit", tool, change: text },
      ...(moved ? [{ ...base, path: moved, op: "edit" as const, tool, change: text }] : []),
    ]
  })
}

export interface ParsedCodex {
  messages: TranscriptMessage[]
  touches: FileTouch[]
}

/**
 * One pass over a rollout. Newer threads ("paginated") record what happened as `item_completed`
 * events. Older ones have an event per kind and no event for commands, which are read from the
 * model's tool calls. `seen` holds the calls already counted: a reverted thread and a subagent can
 * begin with a copy of what came before.
 */
export function parseCodexRollout(raw: string, subagent?: string, seen = new Set<string>()): ParsedCodex {
  const messages: TranscriptMessage[] = []
  let touches: FileTouch[] = []
  const prompt = cachedClip(PROMPT_MAX)
  const rationale = cachedClip(RATIONALE_MAX)
  const calls = new Map<string, FileTouch[]>()
  let paginated = false
  let cwd: string | undefined
  let timestamp: number | undefined

  const isNew = (id: unknown): boolean => {
    const key = string(id)
    if (!key) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }
  const base = (at = cwd): Base => ({ timestamp, cwd: at, subagent, prompt: prompt.get(), rationale: rationale.get() })
  const user = (text: string) => {
    if (!text) return
    prompt.set(text)
    rationale.set(undefined)
    messages.push({ role: "user", text, timestamp })
  }
  const assistant = (text: string) => {
    if (!text) return
    rationale.set(text)
    messages.push({ role: "assistant", text, timestamp })
  }
  /** Tools belong to the message before them. */
  const used = (name: string, input: Json = {}) => {
    const last = messages.at(-1)
    const summary = toolSummary(name, input)
    if (last?.role === "assistant") last.tools = [...(last.tools ?? []), summary]
    else messages.push({ role: "assistant", text: "(used tools)", timestamp, tools: [summary] })
  }
  const patched = (id: unknown, changes: unknown, ok: boolean) => {
    if (!isNew(id)) return
    for (const file of Object.keys(object(changes))) used("apply_patch", { path: localPath(file) })
    if (ok) touches.push(...patchTouches(changes, base()))
  }
  const ran = (id: unknown, command: string, at: string | undefined): FileTouch[] => {
    if (!command || !isNew(id)) return []
    used("exec_command", { command })
    return touchesFromTool("shell", { command }, base(at)).map((t) => ({ ...t, tool: "exec_command" }))
  }

  const onItem = (item: Json) => {
    switch (item.type) {
      case "UserMessage":
        return user(textOf(item.content))
      case "AgentMessage":
        return assistant(textOf(item.content))
      case "FileChange":
        return patched(item.id, item.changes, item.status !== "failed" && item.status !== "declined")
      case "CommandExecution": {
        const found = ran(item.id, commandText(item.command), localPath(item.cwd) ?? cwd)
        if (item.status === "completed") touches.push(...found)
        return
      }
      case "McpToolCall":
        if (isNew(item.id)) used([item.server, item.tool].filter(string).join("."))
    }
  }

  const onEvent = (p: Json) => {
    switch (p.type) {
      case "item_completed":
        return onItem(object(p.item))
      case "user_message":
        return user(textOf(p.message))
      case "agent_message":
        return assistant(textOf(p.message))
      case "patch_apply_end":
        return patched(p.call_id, p.changes, p.success === true)
    }
  }

  const onResponse = (p: Json) => {
    // What the parent told its subagent.
    if (p.type === "agent_message" && subagent) return user(textOf(p.content))
    if (paginated) return
    if (p.type === "function_call" && /^(?:exec_command|shell|shell_command)$/.test(string(p.name) ?? "")) {
      let args: Json
      try {
        args = object(JSON.parse(string(p.arguments) ?? ""))
      } catch {
        return
      }
      const dir = string(args.workdir)
      const found = ran(p.call_id, commandText(args.cmd ?? args.command), dir && cwd ? path.resolve(cwd, dir) : (dir ?? cwd))
      if (!found.length) return
      touches.push(...found)
      if (string(p.call_id)) calls.set(p.call_id as string, found)
    } else if (p.type === "function_call_output") {
      const failed = calls.get(string(p.call_id) ?? "")
      const code = /^(?:Process exited with code|Exit code:) (\d+)/m.exec(textOf(p.output).slice(0, 1000))?.[1]
      if (failed && code && code !== "0") touches = touches.filter((t) => !failed.includes(t))
    }
  }

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    let entry: Json
    try {
      entry = object(JSON.parse(line))
    } catch {
      continue // a line still being written
    }
    const at = Date.parse(string(entry.timestamp) ?? "")
    timestamp = Number.isNaN(at) ? undefined : at
    const p = object(entry.payload)
    if (entry.type === "session_meta") {
      paginated = p.history_mode === "paginated"
      cwd = string(p.cwd) ?? cwd
    } else if (entry.type === "turn_context") cwd = string(p.cwd) ?? cwd
    else if (entry.type === "event_msg") onEvent(p)
    else if (entry.type === "response_item") onResponse(p)
  }
  return { messages, touches }
}

/** Messages of the thread itself (subagents are not part of the digest). */
export async function codexMessages(ref: SessionRef, homeDir = homedir()): Promise<TranscriptMessage[]> {
  const seen = new Set<string>()
  const out: TranscriptMessage[] = []
  const said = new Set<string>()
  for (const file of await codexFiles(ref.sessionId, homeDir)) {
    const raw = await readTranscriptFile(file)
    if (raw === undefined) continue
    for (const m of parseCodexRollout(raw, undefined, seen).messages) {
      const key = `${m.timestamp}:${m.role}:${m.text}`
      if (m.timestamp !== undefined && said.has(key)) continue
      said.add(key)
      out.push(m)
    }
  }
  return out
}

/** Cached file touches of a thread and its subagents. */
export async function codexTouches(ref: SessionRef, store?: TouchStore, homeDir = homedir()): Promise<FileTouch[]> {
  const parts = await withSubagents(ref.sessionId, homeDir)
  if (!parts.length) return []
  const signature: string[] = []
  for (const { file } of parts) {
    try {
      const s = await stat(file)
      signature.push(`${path.basename(file)}:${s.size}:${Math.floor(s.mtimeMs)}`)
    } catch {
      /* gone */
    }
  }
  const sig = `v${CACHE_VERSION}|${signature.join("|")}`
  const cached = store?.getTouches(ref)
  if (cached && cached.sig === sig) return cached.touches
  const seen = new Set<string>()
  const touches: FileTouch[] = []
  for (const { file, subagent } of parts) {
    const raw = await readTranscriptFile(file)
    if (raw !== undefined) touches.push(...parseCodexRollout(raw, subagent, seen).touches)
  }
  touches.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  try {
    store?.putTouches(ref, { sig, touches })
  } catch {
    /* cache write failure is non-fatal */
  }
  return touches
}
