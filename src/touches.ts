import { execFile } from "node:child_process"
import { readFile, readdir, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { shellSegments } from "./detect.ts"
import { readCachedTouches, writeCachedTouches } from "./registry.ts"
import type { FileSessionLink, FileTouch, PRFile, PRRecord, SessionRef } from "./types.ts"

/**
 * File-touch tracking: which authoring session modified which file.
 *
 * Transcripts are the source of truth. Every file-editing tool call (Claude's
 * Edit/Write/MultiEdit/NotebookEdit, OpenCode's edit/write/patch) is extracted
 * along with the user instruction and assistant rationale around it, then
 * cached on disk keyed by a transcript signature. Mapping to a PR resolves
 * absolute tool paths against git roots so worktrees and sessions started
 * outside the repo still line up with GitHub's repo-relative paths.
 */

const exec = promisify(execFile)
export const CACHE_VERSION = 8

export const PROMPT_MAX = 1200
export const RATIONALE_MAX = 1200
const CHANGE_MAX = 900
const COMMAND_MAX = 400

export function clip(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined
  const t = text.trim()
  if (!t) return undefined
  return t.length > max ? `${t.slice(0, max)}…` : t
}

function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim()
}

/**
 * Shell segments that plausibly modify files. A command is split on `;`, `&&`,
 * `||`, `|` and newlines; only segments that write are kept, so a read like
 * `sed -n 1,9p a.ts && echo x >> log` does not count as touching a.ts.
 */
const MUTATING_SEGMENT =
  /^(?:sudo\s+)?(?:sed\s+(?:-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i|mv|cp|rm|touch|truncate|tee|patch|ln|git\s+(?:mv|rm|checkout|restore|apply|am|cherry-pick|revert|stash\s+pop))\b/
// `>`/`>>` to a real target; not `2>`, `&>`, `=>`, `->`, `>=` or /dev/null.
const WRITE_REDIRECT = /(?:^|[\s)])(?<![0-9&=<>-])>{1,2}(?!=)\s*(?!\/dev\/null|&)([^\s&|;)]+)/
const HEREDOC_BODY = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g
const FORMATTER = /\b(?:prettier|eslint|biome|ruff|black|gofmt|rustfmt)\b.*(?:--write|--fix|\s-w\b|\sformat\b)/

/** Shell words of one segment: whitespace-separated outside quotes, quotes removed. */
export function shellWords(segment: string): string[] {
  const words: string[] = []
  let current = ""
  let quote: string | null = null
  let has = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length) current += segment[++i]
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      has = true
    } else if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i]
      has = true
    } else if (/\s/.test(ch)) {
      if (has || current) words.push(current)
      current = ""
      has = false
    } else {
      current += ch
      has = true
    }
  }
  if (has || current) words.push(current)
  return words
}

/**
 * The writing parts of a shell command, and the paths they write.
 * - `cd` is tracked across the chain, so `cd pkg && git mv src/a src/b` yields `pkg/src/a`, `pkg/src/b`.
 * - Explicit writers (sed -i, mv, cp, rm, git mv/rm/checkout, formatters…): every non-flag argument.
 * - Redirects: only the redirect target.
 * Paths stay relative to the session's working directory when the command is relative.
 */
const INTERPRETER = /^(?:python3?|node|bun|deno|ruby|perl)$/
/** Calls that write files from inside a script. */
const SCRIPT_WRITE = /open\([^)]*['"][wax]b?\+?['"]|\.write_text\(|\.write_bytes\(|writeFileSync|writeFile\(|fs\.write|File\.write|\bunlink(Sync)?\(|os\.remove\(|shutil\.(move|copy|rmtree)|\.rename\(|renameSync/
/** String literals that look like file paths (have an extension). */
const PATH_LITERAL = /(['"])((?:\.{0,2}\/)?[^'"\s$`{}]*[A-Za-z0-9_)\]-]\.[A-Za-z0-9]{1,8})\1/g

/** Files an inline script writes: path-like literals, only when the script contains a write call. */
function scriptTargets(script: string): string[] {
  if (!SCRIPT_WRITE.test(script)) return []
  return [...new Set([...script.matchAll(PATH_LITERAL)].map((m) => m[2]))]
}

function mutatingSegments(command: string): { segments: string[]; targets: string[]; scripts: string[] } {
  const segments: string[] = []
  const targets: string[] = []
  const scripts: string[] = []
  let cdDir: string | undefined
  const resolve = (p: string) => (path.isAbsolute(p) || !cdDir ? p : path.join(cdDir, p))
  // Heredoc bodies are data, except when an interpreter runs them (inline scripts).
  const bodies: string[] = []
  const text = command.replace(HEREDOC_BODY, (m, _q, tag: string, rest: string) => {
    bodies.push(m.slice(m.indexOf("\n") + 1, m.lastIndexOf("\n")))
    return `<<${tag}${rest} __HEREDOC_${bodies.length - 1}__`
  })
  for (const raw of shellSegments(text)) {
    const seg = raw.trim().replace(/^[({]+\s*/, "")
    if (!seg) continue
    const words = shellWords(seg)
    const exe = path.basename(words[0] ?? "")
    if (INTERPRETER.test(exe)) {
      const inline: string[] = []
      const heredoc = seg.match(/__HEREDOC_(\d+)__/)
      if (heredoc) inline.push(bodies[Number(heredoc[1])] ?? "")
      const flag = words.findIndex((w) => w === "-c" || w === "-e")
      if (flag >= 0 && words[flag + 1]) inline.push(words[flag + 1])
      for (const script of inline) {
        const hits = scriptTargets(script)
        if (!hits.length) continue
        segments.push(seg.replace(/\s*__HEREDOC_\d+__/, ""))
        scripts.push(script)
        targets.push(...hits.map(resolve))
      }
      continue
    }
    if (words[0] === "cd") {
      if (words[1] && words[1] !== "-") cdDir = resolve(words[1].replace(/^~(?=\/|$)/, process.env.HOME ?? "~"))
      continue
    }
    if (MUTATING_SEGMENT.test(seg) || FORMATTER.test(seg)) {
      segments.push(seg)
      for (const w of words.slice(1)) {
        if (!w || w.startsWith("-") || w.includes("\n")) continue
        targets.push(resolve(w))
      }
      continue
    }
    const redirects = [...seg.matchAll(new RegExp(WRITE_REDIRECT.source, "g"))].map((m) => m[1].replace(/^['"]|['"]$/g, ""))
    if (redirects.length) {
      segments.push(seg)
      targets.push(...redirects.map(resolve))
    }
  }
  return { segments, targets, scripts }
}

function editSummary(oldStr: unknown, newStr: unknown): string | undefined {
  const o = typeof oldStr === "string" ? oldStr : ""
  const n = typeof newStr === "string" ? newStr : ""
  if (!o && !n) return undefined
  const half = Math.floor(CHANGE_MAX / 2)
  const fmt = (s: string, sign: string) =>
    s
      .slice(0, half)
      .split("\n")
      .map((l) => `${sign} ${l}`)
      .join("\n")
  return [o ? fmt(o, "-") : "", n ? fmt(n, "+") : ""].filter(Boolean).join("\n")
}

function writeSummary(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined
  const lines = content.split("\n").length
  return `(wrote ${lines} lines)\n${content.slice(0, 300)}`
}

/** Paths touched by an apply_patch-style envelope. */
function patchPaths(patch: string): { path: string; op: FileTouch["op"] }[] {
  const out: { path: string; op: FileTouch["op"] }[] = []
  for (const line of patch.split("\n")) {
    const m = line.match(/^\*\*\* (Add|Update|Delete) File:\s*(.+)$/)
    if (m) out.push({ path: m[2].trim(), op: m[1] === "Delete" ? "delete" : m[1] === "Add" ? "write" : "edit" })
    const mv = line.match(/^\*\*\* Move to:\s*(.+)$/)
    if (mv) out.push({ path: mv[1].trim(), op: "write" })
  }
  return out
}

/** Normalize one tool call (any agent, after name/arg mapping) into zero or more touches. */
export function touchesFromTool(name: string, input: any, base: Omit<FileTouch, "path" | "op" | "tool">): FileTouch[] {
  const i = input ?? {}
  const tool = name
  const lower = name.toLowerCase()
  const filePath: string | undefined = i.file_path ?? i.filePath ?? i.path ?? i.notebook_path
  switch (lower) {
    case "edit":
      if (!filePath) return []
      return [{ ...base, path: filePath, op: "edit", tool, change: clip(editSummary(i.old_string ?? i.oldString, i.new_string ?? i.newString), CHANGE_MAX) }]
    case "multiedit": {
      if (!filePath) return []
      const edits: any[] = Array.isArray(i.edits) ? i.edits : []
      const change = edits.map((e) => editSummary(e?.old_string ?? e?.oldString, e?.new_string ?? e?.newString)).filter(Boolean).join("\n…\n")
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
      const text = typeof i.patchText === "string" ? i.patchText : typeof i.patch === "string" ? i.patch : typeof i.input === "string" ? i.input : ""
      return patchPaths(text).map((p) => ({ ...base, path: p.path, op: p.op, tool, change: clip(text, CHANGE_MAX) }))
    }
    case "bash":
    case "shell": {
      const command = typeof i.command === "string" ? i.command : ""
      const { segments, targets, scripts } = command ? mutatingSegments(command) : { segments: [], targets: [], scripts: [] }
      if (segments.length === 0) return []
      return [
        {
          ...base,
          path: "",
          op: "shell",
          tool,
          command: clip(segments.join(" ; "), COMMAND_MAX),
          // An inline script is the change itself: show it to the reviewer.
          change: scripts.length ? clip(scripts.join("\n…\n"), CHANGE_MAX) : undefined,
          targets: targets.map((t) => t.slice(0, COMMAND_MAX)),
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
async function extractClaudeFile(file: string, subagent?: string): Promise<FileTouch[]> {
  let raw: string
  try {
    raw = await readFile(file, "utf8")
  } catch {
    return []
  }
  const pending = new Map<string, FileTouch[]>()
  const order: FileTouch[][] = []
  const failed = new Set<string>()
  let prompt: string | undefined
  let rationale: string | undefined

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    let entry: any
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.type !== "user" && entry.type !== "assistant") continue
    const content = entry.message?.content
    const timestamp = entry.timestamp ? Date.parse(entry.timestamp) : undefined
    const sidechain = subagent ?? (entry.isSidechain ? "sidechain" : undefined)
    // Claude's Bash keeps its working directory between calls; each entry records it.
    const entryCwd = typeof entry.cwd === "string" ? entry.cwd : undefined

    if (entry.type === "user") {
      if (entry.isMeta) continue
      if (typeof content === "string") {
        const text = stripReminders(content)
        if (text) {
          prompt = text
          rationale = undefined
        }
        continue
      }
      if (!Array.isArray(content)) continue
      const texts: string[] = []
      for (const part of content) {
        if (part?.type === "tool_result" && part.is_error && typeof part.tool_use_id === "string") failed.add(part.tool_use_id)
        else if (part?.type === "text" && typeof part.text === "string") {
          const t = stripReminders(part.text)
          if (t) texts.push(t)
        }
      }
      if (texts.length) {
        prompt = texts.join("\n\n")
        rationale = undefined
      }
      continue
    }

    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        rationale = part.text
      } else if (part?.type === "tool_use") {
        const found = touchesFromTool(String(part.name ?? ""), part.input, {
          timestamp,
          cwd: entryCwd,
          subagent: sidechain,
          prompt: clip(prompt, PROMPT_MAX),
          rationale: clip(rationale, RATIONALE_MAX),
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

/** Main transcript plus `<transcript>/subagents/agent-*.jsonl`. */
async function claudeFiles(transcriptPath: string): Promise<{ file: string; subagent?: string }[]> {
  const out: { file: string; subagent?: string }[] = [{ file: transcriptPath }]
  const dir = path.join(transcriptPath.replace(/\.jsonl$/, ""), "subagents")
  try {
    for (const name of await readdir(dir)) {
      const m = name.match(/^agent-(.+)\.jsonl$/)
      if (m) out.push({ file: path.join(dir, name), subagent: m[1] })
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

export async function claudeTouches(ref: SessionRef): Promise<FileTouch[]> {
  if (!ref.transcriptPath) return []
  const files = await claudeFiles(ref.transcriptPath)
  const sig = `v${CACHE_VERSION}|${await claudeSignature(files)}`
  const cached = await readCachedTouches(ref)
  if (cached && cached.sig === sig) return cached.touches
  const touches: FileTouch[] = []
  for (const f of files) touches.push(...(await extractClaudeFile(f.file, f.subagent)))
  touches.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  await writeCachedTouches(ref, { sig, touches }).catch(() => {})
  return touches
}

// ---------------------------------------------------------------------------
// OpenCode session messages (ctx.session.context)

export function opencodeTouches(messages: readonly any[], subagent?: string): FileTouch[] {
  const out: FileTouch[] = []
  let prompt: string | undefined
  let rationale: string | undefined
  for (const msg of messages) {
    if (msg?.type === "user") {
      const text = typeof msg.text === "string" ? msg.text.trim() : ""
      if (text) {
        prompt = text
        rationale = undefined
      }
      continue
    }
    if (msg?.type !== "assistant") continue
    for (const part of msg.content ?? []) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        rationale = part.text
      } else if (part?.type === "tool") {
        if (part.state?.status === "error") continue
        out.push(
          ...touchesFromTool(String(part.name ?? ""), part.state?.input, {
            timestamp: part.time?.created ?? msg.time?.created,
            subagent,
            prompt: clip(prompt, PROMPT_MAX),
            rationale: clip(rationale, RATIONALE_MAX),
          }),
        )
      }
    }
  }
  return out
}

/**
 * Cached OpenCode extraction. `signature` should change when the session does
 * (e.g. its time.updated); `load` fetches messages only on a cache miss.
 */
export async function opencodeTouchesCached(
  ref: SessionRef,
  signature: string | undefined,
  load: () => Promise<readonly any[]>,
): Promise<FileTouch[]> {
  const sig = signature ? `v${CACHE_VERSION}|${signature}` : undefined
  if (sig) {
    const cached = await readCachedTouches(ref)
    if (cached && cached.sig === sig) return cached.touches
  }
  const touches = opencodeTouches(await load())
  if (sig) await writeCachedTouches(ref, { sig, touches }).catch(() => {})
  return touches
}

// ---------------------------------------------------------------------------
// Mapping touches onto PR files

const rootCache = new Map<string, string | null>()

/** `git rev-parse --show-toplevel` for a directory (cached; null when not a repo or gone). */
export async function gitRoot(dir: string | undefined): Promise<string | null> {
  if (!dir) return null
  if (rootCache.has(dir)) return rootCache.get(dir)!
  let root: string | null = null
  try {
    const { stdout } = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeout: 5000 })
    root = stdout.trim() || null
  } catch {
    root = null
  }
  rootCache.set(dir, root)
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
    return [...prPaths].filter((p) => p === r || p.startsWith(`${r}/`))
  }
  for (const root of roots) {
    const hits = under(path.relative(root, abs))
    if (hits.length) return hits
  }
  // No root fits (deleted worktree, other checkout): match by path suffix, files only.
  const posix = abs.split(path.sep).join("/")
  return [...prPaths].filter((p) => posix.endsWith(`/${p}`))
}

export interface SessionTouches {
  ref: SessionRef
  touches: FileTouch[]
}

export interface FileMap {
  /** Repo-relative PR path → sessions that touched it, most recent last. */
  byFile: Record<string, FileSessionLink[]>
  /** `${agent}:${sessionId}` → number of distinct PR files the session touched. */
  sessionHits: Record<string, number>
}

export const sessionKeyOf = (ref: Pick<SessionRef, "agent" | "sessionId">) => `${ref.agent}:${ref.sessionId}`

/** Build the file → sessions map for a PR. Renames match on either side. */
export async function mapTouchesToFiles(pr: PRRecord, files: PRFile[], sessions: SessionTouches[]): Promise<FileMap> {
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
  const prRoot = await gitRoot(pr.directory)
  const byFile: Record<string, FileSessionLink[]> = {}
  const sessionHits: Record<string, number> = {}

  for (const { ref, touches } of sessions) {
    const roots = [await gitRoot(ref.cwd), prRoot].filter((r): r is string => Boolean(r))
    const perFile = new Map<string, FileTouch[]>()
    const add = (target: string, touch: FileTouch) => {
      const list = perFile.get(target) ?? []
      list.push(touch)
      perFile.set(target, list)
    }
    for (const touch of touches) {
      const cwd = touch.cwd ?? ref.cwd
      const touchRoots = touch.cwd && touch.cwd !== ref.cwd ? [...new Set([(await gitRoot(touch.cwd)) ?? "", ...roots].filter(Boolean))] : roots
      if (touch.op === "shell") {
        // A target counts when it is a PR file or a folder containing one (folder moves).
        for (const target of touch.targets ?? []) for (const p of shellTargetMatches(target, cwd, touchRoots, prPaths)) add(alias.get(p)!, touch)
        continue
      }
      const rel = relativize(touch.path, cwd, touchRoots, prPaths)
      if (rel && alias.has(rel)) add(alias.get(rel)!, touch)
    }
    if (perFile.size === 0) continue
    sessionHits[sessionKeyOf(ref)] = perFile.size
    for (const [file, list] of perFile) {
      const stamps = list.map((t) => t.timestamp).filter((t): t is number => typeof t === "number")
      ;(byFile[file] ??= []).push({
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

/** Does this edit's snippet overlap the chunk's changed lines? */
export function touchMatchesChunk(touch: FileTouch, chunk: { added: Set<string>; removed: Set<string> }): boolean {
  if (touch.op === "shell") return false
  const { added, removed } = snippetLines(touch)
  return added.some((l) => chunk.added.has(l)) || removed.some((l) => chunk.removed.has(l))
}

export interface RenderScope {
  /** Human label for the scope, e.g. "chunk 3/12 (lines 400–600)". */
  label: string
  /** Changed lines of the chunk; touches are filtered to those overlapping it. */
  lines: { added: Set<string>; removed: Set<string> }
}

/**
 * Render the per-file history block for the reviewer's focused-file context.
 * With a scope (chunked review of a large file), only edits whose snippets
 * overlap the chunk are shown; if none do, the whole file history is shown
 * with a note. When over budget, the oldest edits are dropped first.
 */
export function renderFileHistory(filePath: string, links: FileSessionLink[], scope?: RenderScope): string {
  if (links.length === 0) {
    return `No captured authoring session edited ${filePath}. Its changes are unexplained by the history: they may come from a human, a tool run, a merge, or an uncaptured session. Call this out when reviewing it.`
  }
  let scoped = links
  let note = ""
  if (scope) {
    const filtered = links
      .map((l) => ({ ...l, touches: l.touches.filter((t) => touchMatchesChunk(t, scope.lines)) }))
      .filter((l) => l.touches.length > 0)
    if (filtered.length > 0) {
      scoped = filtered
      note = `Edits to ${filePath} whose snippets match ${scope.label}:`
    } else {
      note = `No recorded edit snippet matches ${scope.label} exactly (snippets are truncated, or the code came from a whole-file write or shell command). Full history of ${filePath} follows:`
    }
  }

  const header = note || `Sessions that modified ${filePath} (oldest first):`
  // Kept touches per session; the oldest are dropped first when over budget.
  const blocks = scoped.map((link) => ({ link, touches: [...link.touches] }))

  // Repeated instructions/rationales are elided against the previous *shown* touch,
  // so dedup happens at render time, after truncation.
  const renderBlock = ({ link, touches }: (typeof blocks)[number]): string[] => {
    if (touches.length === 0) return []
    const out = [
      `\n### ${link.agent} session ${link.sessionId} — ${link.edits} edit${link.edits === 1 ? "" : "s"} to this file${link.shellMentions ? `, ${link.shellMentions} shell command(s) naming it` : ""}`,
    ]
    let lastPrompt: string | undefined
    let lastRationale: string | undefined
    for (const t of touches) {
      const when = t.timestamp ? new Date(t.timestamp).toISOString() : "unknown time"
      const who = t.subagent ? ` (subagent ${t.subagent})` : ""
      out.push(`\n- ${when} · ${t.tool}${who}`)
      if (t.prompt && t.prompt !== lastPrompt) {
        out.push(`  ${t.subagent ? "Subagent assignment" : "User instruction"} in effect:\n  > ${t.prompt.replace(/\n/g, "\n  > ")}`)
        lastPrompt = t.prompt
      }
      if (t.rationale && t.rationale !== lastRationale) {
        out.push(`  Agent said just before:\n  > ${t.rationale.replace(/\n/g, "\n  > ")}`)
        lastRationale = t.rationale
      }
      if (t.command) out.push(`  Command: \`${t.command}\``)
      if (t.change) out.push("  Change:\n  ```\n" + t.change.replace(/^/gm, "  ") + "\n  ```")
    }
    return out
  }

  let dropped = 0
  const render = () => {
    const omitted = dropped ? [`[${dropped} older edit(s) omitted to fit the context budget; most recent kept]`] : []
    return [header, ...omitted, ...blocks.flatMap(renderBlock)].join("\n")
  }
  let text = render()
  while (text.length > FILE_HISTORY_LIMIT) {
    const remaining = blocks.reduce((n, b) => n + b.touches.length, 0)
    const block = blocks.find((b) => b.touches.length > 0)
    if (!block || remaining <= 1) break
    block.touches.shift()
    dropped++
    text = render()
  }
  return text.length > FILE_HISTORY_LIMIT ? text.slice(0, FILE_HISTORY_LIMIT) : text
}
