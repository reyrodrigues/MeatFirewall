import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { FileSessionLink, FileTouch, PRFile, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { FileMap, Store, ToolRunner } from "../ports.ts"
import { redactText } from "../publish/secrets.ts"
import { readTranscriptFile, safeTranscriptPath } from "./paths.ts"
import { mutatingSegments } from "./shell.ts"

/**
 * File-touch tracking: which authoring session modified which file.
 *
 * Transcripts are the source of truth. Every file-editing tool call (Claude's
 * Edit/Write/MultiEdit/NotebookEdit, OpenCode's edit/write/patch, Antigravity's
 * edit_file/write_file/replace_file_content/...) is extracted along with the
 * user instruction and assistant rationale around it, then cached via Store
 * keyed by a transcript signature.
 */

export const CACHE_VERSION = 9

export const PROMPT_MAX = 1200
export const RATIONALE_MAX = 1200
const CHANGE_MAX = 900
const COMMAND_MAX = 400

export type TouchStore = Pick<Store, "getTouches" | "putTouches">

/**
 * The first `max` characters, redacted first when something is cut off: half a secret is
 * recognised by no rule, and would be published later.
 */
const head = (text: string, max: number): string => (text.length > max ? redactText(text, "transcript").text.slice(0, max) : text)

export function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined
  const t = text.trim()
  if (!t) return undefined
  return t.length > max ? `${head(t, max)}…` : t
}

/** Lazily clips and redacts a value once per change, avoiding repeated work across tool calls. */
export function cachedClip(max: number): { set(next: string | undefined): void; get(): string | undefined } {
  let raw: string | undefined
  let computed = false
  let value: string | undefined
  return {
    set(next) {
      if (next === raw) return
      raw = next
      computed = false
      value = undefined
    },
    get() {
      if (!computed) {
        value = clip(raw, max)
        computed = true
      }
      return value
    },
  }
}

const OPEN_REMINDER = "<system-reminder>"
const CLOSE_REMINDER = "</system-reminder>"

function stripReminders(text: string): string {
  let idx = text.indexOf(OPEN_REMINDER)
  if (idx < 0) return text.trim()
  let out = ""
  let pos = 0
  while (idx >= 0) {
    out += text.slice(pos, idx)
    const end = text.indexOf(CLOSE_REMINDER, idx + OPEN_REMINDER.length)
    if (end < 0) {
      out += text.slice(idx)
      return out.trim()
    }
    pos = end + CLOSE_REMINDER.length
    idx = text.indexOf(OPEN_REMINDER, pos)
  }
  out += text.slice(pos)
  return out.trim()
}

function editSummary(oldStr: unknown, newStr: unknown): string | undefined {
  const o = typeof oldStr === "string" ? oldStr : ""
  const n = typeof newStr === "string" ? newStr : ""
  if (!o && !n) return undefined
  const half = Math.floor(CHANGE_MAX / 2)
  const fmt = (s: string, sign: string) =>
    head(s, half)
      .split("\n")
      .map((l) => `${sign} ${l}`)
      .join("\n")
  return [o ? fmt(o, "-") : "", n ? fmt(n, "+") : ""].filter(Boolean).join("\n")
}

function writeSummary(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined
  const lines = content.split("\n").length
  return `(wrote ${lines} lines)\n${head(content, 300)}`
}

/** Paths touched by an apply_patch-style envelope. */
function patchPaths(patch: string): { path: string; op: FileTouch["op"] }[] {
  const out: { path: string; op: FileTouch["op"] }[] = []
  for (const line of patch.split("\n")) {
    const m = line.match(/^\*\*\* (Add|Update|Delete) File:\s*(.+)$/)
    if (m && m[2]) {
      out.push({ path: m[2].trim(), op: m[1] === "Delete" ? "delete" : m[1] === "Add" ? "write" : "edit" })
    }
    const mv = line.match(/^\*\*\* Move to:\s*(.+)$/)
    if (mv && mv[1]) out.push({ path: mv[1].trim(), op: "write" })
  }
  return out
}

/** Normalize one tool call (any agent, after name/arg mapping) into zero or more touches. */
export function touchesFromTool(
  name: string,
  input: unknown,
  base: Omit<FileTouch, "path" | "op" | "tool">,
): FileTouch[] {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  const tool = name
  const lower = name.toLowerCase()
  const rawPath = i.file_path ?? i.filePath ?? i.path ?? i.notebook_path
  const filePath = typeof rawPath === "string" ? rawPath : undefined
  switch (lower) {
    case "edit":
      if (!filePath) return []
      return [
        {
          ...base,
          path: filePath,
          op: "edit",
          tool,
          change: clip(editSummary(i.old_string ?? i.oldString, i.new_string ?? i.newString), CHANGE_MAX),
        },
      ]
    case "multiedit": {
      if (!filePath) return []
      const edits = Array.isArray(i.edits) ? i.edits : []
      const change = edits
        .map((e) => {
          const rec = e && typeof e === "object" ? (e as Record<string, unknown>) : undefined
          return editSummary(rec?.old_string ?? rec?.oldString, rec?.new_string ?? rec?.newString)
        })
        .filter(Boolean)
        .join("\n…\n")
      return [{ ...base, path: filePath, op: "edit", tool, change: clip(change, CHANGE_MAX) }]
    }
    case "write":
      if (!filePath) return []
      return [{ ...base, path: filePath, op: "write", tool, change: clip(writeSummary(i.content), CHANGE_MAX) }]
    case "notebookedit":
      if (!filePath) return []
      return [{ ...base, path: filePath, op: "edit", tool, change: clip(editSummary("", i.new_source), CHANGE_MAX) }]
    case "patch":
    case "apply_patch": {
      const text =
        typeof i.patchText === "string"
          ? i.patchText
          : typeof i.patch === "string"
            ? i.patch
            : typeof i.input === "string"
              ? i.input
              : ""
      return patchPaths(text).map((p) => ({ ...base, path: p.path, op: p.op, tool, change: clip(text, CHANGE_MAX) }))
    }
    case "bash":
    case "shell": {
      const command = typeof i.command === "string" ? i.command : ""
      const { segments, targets, scripts } = command
        ? mutatingSegments(command)
        : { segments: [], targets: [], scripts: [] }
      if (segments.length === 0) return []
      return [
        {
          ...base,
          path: "",
          op: "shell",
          tool,
          command: clip(segments.join(" ; "), COMMAND_MAX),
          change: scripts.length ? clip(scripts.join("\n…\n"), CHANGE_MAX) : undefined,
          targets: targets.map((t) => head(t, COMMAND_MAX)),
        },
      ]
    }
    default:
      return []
  }
}

// ---------------------------------------------------------------------------
// Claude Code JSONL

/**
 * Extract touches from one Claude JSONL file. Edits whose tool_result came back
 * as an error are dropped (the file was not changed).
 */
export async function extractClaudeFile(file: string, subagent?: string, onRead?: (raw: string) => void): Promise<FileTouch[]> {
  const raw = await readTranscriptFile(file)
  if (raw === undefined) return []
  onRead?.(raw)
  const pending = new Map<string, FileTouch[]>()
  const pendingTools = new Set<string>()
  const seenUserParents = new Set<string>()
  const order: FileTouch[][] = []
  const failed = new Set<string>()
  const prompt = cachedClip(PROMPT_MAX)
  const rationale = cachedClip(RATIONALE_MAX)

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!entry || typeof entry !== "object") continue
    const rec = entry as Record<string, unknown>
    if (rec.type !== "user" && rec.type !== "assistant") continue
    const msg = rec.message && typeof rec.message === "object" ? (rec.message as Record<string, unknown>) : undefined
    const content = msg?.content
    const parsedTs = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : undefined
    const timestamp = parsedTs !== undefined && !Number.isNaN(parsedTs) ? parsedTs : undefined
    const sidechain = subagent ?? (rec.isSidechain ? "sidechain" : undefined)
    const entryCwd = typeof rec.cwd === "string" ? rec.cwd : undefined
    const parentUuid = typeof rec.parentUuid === "string" && rec.parentUuid ? rec.parentUuid : undefined

    if (rec.type === "user") {
      if (rec.isMeta) continue
      if (typeof content === "string") {
        if (pendingTools.size > 0) continue
        if (parentUuid && seenUserParents.has(parentUuid)) continue
        if (parentUuid) seenUserParents.add(parentUuid)
        const text = stripReminders(content)
        if (text) {
          prompt.set(text)
          rationale.set(undefined)
        }
        continue
      }
      if (!Array.isArray(content)) continue
      const texts: string[] = []
      let hasToolResult = false
      for (const rawPart of content) {
        if (!rawPart || typeof rawPart !== "object") continue
        const part = rawPart as Record<string, unknown>
        if (part.type === "tool_result") {
          hasToolResult = true
          if (typeof part.tool_use_id === "string") {
            if (pendingTools.has(part.tool_use_id)) pendingTools.delete(part.tool_use_id)
            if (part.is_error) failed.add(part.tool_use_id)
          }
        } else if (part.type === "text" && typeof part.text === "string") {
          const t = stripReminders(part.text)
          if (t) texts.push(t)
        }
      }
      if (texts.length) {
        if (pendingTools.size > 0 || hasToolResult) continue
        if (parentUuid && seenUserParents.has(parentUuid)) continue
        if (parentUuid) seenUserParents.add(parentUuid)
        prompt.set(texts.join("\n\n"))
        rationale.set(undefined)
      }
      continue
    }

    if (!Array.isArray(content)) continue
    for (const rawPart of content) {
      if (!rawPart || typeof rawPart !== "object") continue
      const part = rawPart as Record<string, unknown>
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        rationale.set(part.text)
      } else if (part.type === "tool_use") {
        if (typeof part.id === "string" && part.id) pendingTools.add(part.id)
        const found = touchesFromTool(String(part.name ?? ""), part.input, {
          timestamp,
          cwd: entryCwd,
          subagent: sidechain,
          prompt: prompt.get(),
          rationale: rationale.get(),
        })
        if (found.length === 0) continue
        if (typeof part.id === "string") pending.set(part.id, found)
        order.push(found)
      }
    }
  }
  const failedTouches = new Set<FileTouch[]>()
  for (const id of failed) {
    const t = pending.get(id)
    if (t) failedTouches.add(t)
  }
  return order.filter((t) => !failedTouches.has(t)).flat()
}

const MAX_SUBAGENTS = 50

/** Main transcript plus `<transcript>/subagents/agent-*.jsonl`. */
async function claudeFiles(transcriptPath: string, homeDir: string): Promise<{ file: string; subagent?: string }[]> {
  const out: { file: string; subagent?: string }[] = [{ file: transcriptPath }]
  const dir = path.join(transcriptPath.replace(/\.jsonl$/, ""), "subagents")
  try {
    for (const name of (await readdir(dir)).slice(0, MAX_SUBAGENTS)) {
      const m = name.match(/^agent-(.+)\.jsonl$/)
      if (!m || !m[1]) continue
      const safe = safeTranscriptPath("claude-code", path.join(dir, name), homeDir, { mustExist: true })
      if (safe) out.push({ file: safe, subagent: m[1] })
    }
  } catch {
    /* no subagents */
  }
  return out
}

async function claudeSignature(files: { file: string }[]): Promise<string> {
  const parts: string[] = []
  for (const { file } of files) {
    try {
      const s = await stat(file)
      parts.push(`${path.basename(file)}:${s.size}:${Math.floor(s.mtimeMs)}`)
    } catch {
      /* missing */
    }
  }
  return parts.join("|")
}

export async function claudeTouches(ref: SessionRef, store?: TouchStore, onMainRead?: (raw: string) => void, homeDir = homedir()): Promise<FileTouch[]> {
  const safe = safeTranscriptPath("claude-code", ref.transcriptPath, homeDir, { mustExist: true, sessionId: ref.sessionId })
  if (!safe) return []
  const files = await claudeFiles(safe, homeDir)
  const sig = `v${CACHE_VERSION}|${await claudeSignature(files)}`
  const cached = store?.getTouches(ref)
  if (cached && cached.sig === sig) return cached.touches
  const touches: FileTouch[] = []
  for (let i = 0; i < files.length; i++) {
    const f = files[i]!
    touches.push(...(await extractClaudeFile(f.file, f.subagent, i === 0 ? onMainRead : undefined)))
  }
  touches.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  try {
    store?.putTouches(ref, { sig, touches })
  } catch {
    /* cache write failure is non-fatal */
  }
  return touches
}

// ---------------------------------------------------------------------------
// Mapping touches onto PR files

/** `git rev-parse --show-toplevel` for a directory (cached; null when not a repo or gone). */
export async function gitRoot(
  tools: ToolRunner,
  dir: string | undefined,
  cache: Map<string, string | null>,
): Promise<string | null> {
  if (!dir) return null
  if (cache.has(dir)) return cache.get(dir) ?? null
  let root: string | null = null
  try {
    const { stdout } = await tools.run("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeoutMs: 5000 })
    root = stdout.trim() || null
  } catch {
    root = null
  }
  cache.set(dir, root)
  return root
}

/**
 * Resolve a tool path to a repo-relative path, given candidate repo roots.
 * Falls back to suffix matching against the PR's own paths when no root fits
 * (e.g. the session's worktree has since been deleted).
 */
function relativize(toolPath: string, cwd: string | undefined, roots: string[], prPaths: Set<string>): string | undefined {
  const abs = path.isAbsolute(toolPath) ? path.normalize(toolPath) : cwd ? path.resolve(cwd, toolPath) : toolPath
  for (const root of roots) {
    const rel = path.relative(root, abs)
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/")
  }
  const posix = abs.split(path.sep).join("/")
  let best: string | undefined
  for (const p of prPaths) {
    if (posix === p || posix.endsWith(`/${p}`)) {
      if (!best || p.length > best.length) best = p
    }
  }
  return best
}

/** PR paths a shell target writes: the file itself, or every PR file under a target folder. */
function shellTargetMatches(target: string, cwd: string | undefined, roots: string[], prPaths: Set<string>): string[] {
  if (!target || target.length > 1000) return []
  const abs = path.isAbsolute(target) ? path.normalize(target) : cwd ? path.resolve(cwd, target) : path.normalize(target)
  const under = (rel: string) => {
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return []
    const r = rel.split(path.sep).join("/").replace(/\/+$/, "")
    const prefix = `${r}/`
    const hits: string[] = []
    for (const p of prPaths) if (p === r || p.startsWith(prefix)) hits.push(p)
    return hits
  }
  for (const root of roots) {
    const hits = under(path.relative(root, abs))
    if (hits.length) return hits
  }
  const posix = abs.split(path.sep).join("/")
  const hits: string[] = []
  for (const p of prPaths) if (posix.endsWith(`/${p}`)) hits.push(p)
  return hits
}

export interface SessionTouches {
  ref: SessionRef
  touches: FileTouch[]
}

export const sessionKeyOf = (ref: Pick<SessionRef, "agent" | "sessionId">) => `${ref.agent}:${ref.sessionId}`

/** Build the file → sessions map for a PR. Renames match on either side. */
export async function mapTouchesToFiles(
  tools: ToolRunner,
  pr: PRRecord,
  files: PRFile[],
  sessions: SessionTouches[],
  rootCache = new Map<string, string | null>(),
): Promise<FileMap> {
  const prPaths = new Set<string>()
  const alias = new Map<string, string>()
  for (const f of files) {
    prPaths.add(f.path)
    alias.set(f.path, f.path)
    if (f.previousPath) {
      prPaths.add(f.previousPath)
      alias.set(f.previousPath, f.path)
    }
  }
  const prRoot = await gitRoot(tools, pr.directory, rootCache)
  const byFile: Record<string, FileSessionLink[]> = Object.create(null)
  const sessionHits: Record<string, number> = Object.create(null)

  for (const { ref, touches } of sessions) {
    const roots = [await gitRoot(tools, ref.cwd, rootCache), prRoot].filter((r): r is string => Boolean(r))
    const perFile = new Map<string, FileTouch[]>()
    const add = (target: string, touch: FileTouch) => {
      const list = perFile.get(target) ?? []
      list.push(touch)
      perFile.set(target, list)
    }
    for (const touch of touches) {
      const cwd = touch.cwd ?? ref.cwd
      const touchRoots =
        touch.cwd && touch.cwd !== ref.cwd
          ? [...new Set([(await gitRoot(tools, touch.cwd, rootCache)) ?? "", ...roots].filter(Boolean))]
          : roots
      if (touch.op === "shell") {
        for (const target of touch.targets ?? []) {
          for (const p of shellTargetMatches(target, cwd, touchRoots, prPaths)) {
            const mapped = alias.get(p)
            if (mapped) add(mapped, touch)
          }
        }
        continue
      }
      const rel = relativize(touch.path, cwd, touchRoots, prPaths)
      const mapped = rel ? alias.get(rel) : undefined
      if (mapped) add(mapped, touch)
    }
    if (perFile.size === 0) continue
    sessionHits[sessionKeyOf(ref)] = perFile.size
    for (const [file, list] of perFile) {
      const stamps = list.map((t) => t.timestamp).filter((t): t is number => typeof t === "number")
      if (!Object.hasOwn(byFile, file)) byFile[file] = []
      byFile[file]!.push({
        agent: ref.agent,
        sessionId: ref.sessionId,
        transcriptPath: ref.transcriptPath,
        edits: list.filter((t) => t.op !== "shell").length,
        shellMentions: list.filter((t) => t.op === "shell").length,
        firstAt: stamps.length ? Math.min(...stamps) : undefined,
        lastAt: stamps.length ? Math.max(...stamps) : undefined,
        touches: list,
      })
    }
  }
  for (const links of Object.values(byFile)) links.sort((a, b) => (a.lastAt ?? 0) - (b.lastAt ?? 0))
  return { byFile, sessionHits }
}

const FILE_HISTORY_LIMIT = 40_000
const MIN_MATCH_LINE = 6

/** Lines an edit introduced (or removed), from its change snippet. */
function snippetLines(touch: FileTouch): { added: string[]; removed: string[] } {
  const added: string[] = []
  const removed: string[] = []
  if (!touch.change) return { added, removed }
  const lines = touch.change.split("\n")
  const isEdit = touch.op === "edit" && lines.some((l) => l.startsWith("+ ") || l.startsWith("- "))
  for (const raw of lines) {
    if (raw.startsWith("(wrote ")) continue
    if (isEdit) {
      if (raw.startsWith("+ ")) added.push(raw.slice(2).trim())
      else if (raw.startsWith("- ")) removed.push(raw.slice(2).trim())
    } else {
      added.push(raw.replace(/^[+ ]/, "").trim())
    }
  }
  const keep = (l: string) => l.length >= MIN_MATCH_LINE && l !== "…"
  return { added: added.filter(keep), removed: removed.filter(keep) }
}

/** Convert `changedLines` string array (prefixed with `+ ` / `- `, or plain lines) to lookup sets. */
function chunkLineSets(lines: string[]): { added: Set<string>; removed: Set<string> } {
  const added = new Set<string>()
  const removed = new Set<string>()
  for (const raw of lines) {
    if (raw.startsWith("+ ")) added.add(raw.slice(2).trim())
    else if (raw.startsWith("- ")) removed.add(raw.slice(2).trim())
    else {
      const trimmed = raw.trim()
      added.add(trimmed)
      removed.add(trimmed)
    }
  }
  return { added, removed }
}

/** Does this edit's snippet overlap the chunk's changed lines? */
export function touchMatchesChunk(touch: FileTouch, chunk: { added: Set<string>; removed: Set<string> }): boolean {
  if (touch.op === "shell") return false
  const { added, removed } = snippetLines(touch)
  return added.some((l) => chunk.added.has(l)) || removed.some((l) => chunk.removed.has(l))
}

/**
 * Render the per-file history block for the reviewer's focused-file context.
 * With a chunk scope (large file), only edits whose snippets overlap the chunk
 * are shown; if none do, the whole file history is shown with a note. When over
 * budget, the oldest edits are dropped first.
 */
export function renderFileHistory(
  filePath: string,
  links: FileSessionLink[],
  chunk?: { label: string; lines: string[] },
): string {
  if (links.length === 0) {
    return `No captured authoring session edited ${filePath}. Its changes are unexplained by the history: they may come from a human, a tool run, a merge, or an uncaptured session. Call this out when reviewing it.`
  }
  let scoped = links
  let note = ""
  if (chunk) {
    const sets = chunkLineSets(chunk.lines)
    const filtered = links
      .map((l) => ({ ...l, touches: l.touches.filter((t) => touchMatchesChunk(t, sets)) }))
      .filter((l) => l.touches.length > 0)
    if (filtered.length > 0) {
      scoped = filtered
      note = `Edits to ${filePath} whose snippets match ${chunk.label}:`
    } else {
      note = `No recorded edit snippet matches ${chunk.label} exactly (snippets are truncated, or the code came from a whole-file write or shell command). Full history of ${filePath} follows:`
    }
  }

  const header = note || `Sessions that modified ${filePath} (oldest first):`
  const blockHeading = (link: FileSessionLink) =>
    `\n### ${link.agent} session ${link.sessionId} — ${link.edits} edit${link.edits === 1 ? "" : "s"} to this file${link.shellMentions ? `, ${link.shellMentions} shell command(s) naming it` : ""}`
  const formatPrompt = (t: FileTouch) =>
    `  ${t.subagent ? "Subagent assignment" : "User instruction"} in effect:\n  > ${t.prompt!.replace(/\n/g, "\n  > ")}`
  const formatRationale = (t: FileTouch) =>
    `  Agent said just before:\n  > ${t.rationale!.replace(/\n/g, "\n  > ")}`
  const omittedLine = (dropped: number) =>
    `[${dropped} older edit(s) omitted to fit the context budget; most recent kept]`

  const totalTouches = scoped.reduce((n, l) => n + l.touches.length, 0)
  if (totalTouches === 0) return header

  // Accumulate newest-first in O(T) so trimming to FILE_HISTORY_LIMIT never re-renders the whole string.
  const keptSlices: { link: FileSessionLink; start: number }[] = []
  let keptCount = 0
  let bodyLen = 0
  let full = false

  for (let bi = scoped.length - 1; bi >= 0 && !full; bi--) {
    const link = scoped[bi]!
    const touches = link.touches
    if (touches.length === 0) continue
    const headingLen = blockHeading(link).length + 1
    let start = touches.length
    let nextPrompt: { value: string; len: number } | undefined
    let nextRationale: { value: string; len: number } | undefined

    for (let ti = touches.length - 1; ti >= 0; ti--) {
      const t = touches[ti]!
      const when = t.timestamp ? new Date(t.timestamp).toISOString() : "unknown time"
      const who = t.subagent ? ` (subagent ${t.subagent})` : ""
      let delta = `\n- ${when} · ${t.tool}${who}`.length + 1
      if (start === touches.length) delta += headingLen
      if (t.command) delta += `  Command: \`${t.command}\``.length + 1
      if (t.change) delta += "  Change:\n  ```\n".length + t.change.replace(/^/gm, "  ").length + "\n  ```".length + 1

      let pLen = 0
      if (t.prompt) {
        pLen = formatPrompt(t).length + 1
        delta += pLen - (nextPrompt?.value === t.prompt ? nextPrompt.len : 0)
      }
      let rLen = 0
      if (t.rationale) {
        rLen = formatRationale(t).length + 1
        delta += rLen - (nextRationale?.value === t.rationale ? nextRationale.len : 0)
      }

      const nextDropped = totalTouches - (keptCount + 1)
      const omittedLen = nextDropped > 0 ? omittedLine(nextDropped).length + 1 : 0
      if (keptCount > 0 && header.length + omittedLen + bodyLen + delta > FILE_HISTORY_LIMIT) {
        full = true
        break
      }

      bodyLen += delta
      keptCount++
      start = ti
      if (t.prompt) nextPrompt = { value: t.prompt, len: pLen }
      if (t.rationale) nextRationale = { value: t.rationale, len: rLen }
    }
    if (start < touches.length) keptSlices.push({ link, start })
  }

  keptSlices.reverse()
  const dropped = totalTouches - keptCount
  const out: string[] = [header]
  if (dropped > 0) out.push(omittedLine(dropped))
  for (const { link, start } of keptSlices) {
    out.push(blockHeading(link))
    let lastPrompt: string | undefined
    let lastRationale: string | undefined
    for (let i = start; i < link.touches.length; i++) {
      const t = link.touches[i]!
      const when = t.timestamp ? new Date(t.timestamp).toISOString() : "unknown time"
      const who = t.subagent ? ` (subagent ${t.subagent})` : ""
      out.push(`\n- ${when} · ${t.tool}${who}`)
      if (t.prompt && t.prompt !== lastPrompt) {
        out.push(formatPrompt(t))
        lastPrompt = t.prompt
      }
      if (t.rationale && t.rationale !== lastRationale) {
        out.push(formatRationale(t))
        lastRationale = t.rationale
      }
      if (t.command) out.push(`  Command: \`${t.command}\``)
      if (t.change) out.push("  Change:\n  ```\n" + t.change.replace(/^/gm, "  ") + "\n  ```")
    }
  }
  const text = out.join("\n")
  return text.length > FILE_HISTORY_LIMIT ? text.slice(0, FILE_HISTORY_LIMIT) : text
}
