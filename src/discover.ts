import type { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { open, readFile, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { antigravityTouches, antigravityTranscript } from "./antigravity.ts"
import { fetchDetails, fetchFiles } from "./github.ts"
import { registryHome, savePR } from "./registry.ts"
import { claudeTouches, gitRoot, mapTouchesToFiles, opencodeTouchesCached, sessionKeyOf } from "./touches.ts"
import type { PRFile, PRRecord, SessionRef } from "./types.ts"

/**
 * Session discovery from history: find the authoring sessions of a PR without
 * relying on a capture hook (hook missed it, PR added manually, PR opened from
 * the web UI…).
 *
 * 1. Candidate working directories: Claude project folders, the session index,
 *    Antigravity workspaces. Keep those whose git remote is the PR's GitHub repo.
 * 2. In those, sessions active within the window (old sessions are ignored).
 * 3. Attach a session when there is evidence it worked on this PR: it mentions
 *    the PR URL, ran on the PR's head branch (Claude records `gitBranch`), or
 *    edited files the PR changes.
 */

const exec = promisify(execFile)
const WINDOW_MS = 14 * 24 * 3600 * 1000

/** "owner/repo" (lowercase) from a GitHub remote URL (https, ssh or git@). */
export function githubSlug(remote: string): string | undefined {
  const m = remote.trim().match(/github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/)
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined
}

const slugCache = new Map<string, Set<string>>()

/** Every GitHub repo any remote of the checkout at `dir` points to (origin, upstream, forks). */
async function remoteSlugs(dir: string): Promise<Set<string>> {
  const hit = slugCache.get(dir)
  if (hit) return hit
  const out = new Set<string>()
  if (existsSync(dir)) {
    try {
      const { stdout } = await exec("git", ["remote", "-v"], { cwd: dir, timeout: 5000 })
      for (const line of stdout.split("\n")) {
        const slug = githubSlug(line.split(/\s+/)[1] ?? "")
        if (slug) out.add(slug)
      }
    } catch {
      /* not a repo */
    }
  }
  slugCache.set(dir, out)
  return out
}

/** First `cwd` recorded in a Claude transcript (read from its head only). */
async function claudeCwd(file: string): Promise<string | undefined> {
  let handle
  try {
    handle = await open(file, "r")
    const buf = Buffer.alloc(256 * 1024)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const m = buf.subarray(0, bytesRead).toString("utf8").match(/"cwd":"((?:[^"\\]|\\.)*)"/)
    return m ? JSON.parse(`"${m[1]}"`) : undefined
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
}

interface ClaudeCandidate {
  cwd: string
  files: string[]
}

/** Recent Claude sessions grouped by project folder (main transcripts only; subagents ride along). */
async function recentClaudeProjects(cutoff: number): Promise<ClaudeCandidate[]> {
  const base = path.join(homedir(), ".claude", "projects")
  let dirs: string[] = []
  try {
    dirs = await readdir(base)
  } catch {
    return []
  }
  const out: ClaudeCandidate[] = []
  for (const d of dirs) {
    const dir = path.join(base, d)
    let names: string[] = []
    try {
      names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"))
    } catch {
      continue
    }
    const recent: { file: string; mtime: number }[] = []
    for (const n of names) {
      try {
        const s = await stat(path.join(dir, n))
        if (s.mtimeMs >= cutoff) recent.push({ file: path.join(dir, n), mtime: s.mtimeMs })
      } catch {
        /* vanished */
      }
    }
    if (recent.length === 0) continue
    recent.sort((a, b) => b.mtime - a.mtime)
    const cwd = await claudeCwd(recent[0].file)
    if (cwd) out.push({ cwd, files: recent.map((r) => r.file) })
  }
  return out
}

/** Recent root Antigravity conversations with their workspace folders. */
async function recentAntigravity(cutoff: number): Promise<{ id: string; dirs: string[] }[]> {
  const out: { id: string; dirs: string[] }[] = []
  const since = new Date(cutoff).toISOString().replace("T", " ").slice(0, 19)
  for (const app of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
    const db = path.join(homedir(), ".gemini", app, "conversation_summaries.db")
    if (!existsSync(db)) continue
    try {
      const { stdout } = await exec(
        "sqlite3",
        [
          "-readonly",
          "-json",
          `file:${encodeURI(db)}?mode=ro`,
          `SELECT conversation_id AS id, workspace_uris AS uris FROM conversation_summaries WHERE parent_conversation_id = '' AND last_modified_time >= '${since}';`,
        ],
        { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      )
      const rows = stdout.trim() ? (JSON.parse(stdout) as { id: string; uris: string }[]) : []
      for (const row of rows) {
        let uris: string[] = []
        try {
          uris = JSON.parse(row.uris)
        } catch {
          /* malformed */
        }
        const dirs = uris.filter((u) => u.startsWith("file://")).map((u) => decodeURIComponent(u.slice("file://".length)))
        if (row.id && dirs.length) out.push({ id: row.id, dirs })
      }
    } catch {
      /* sqlite3 unavailable */
    }
  }
  return out
}

/** Working directories from the hook session index (SessionStart records). */
async function indexedCwds(cutoff: number): Promise<SessionRef[]> {
  const dir = path.join(registryHome(), "sessions")
  const out: SessionRef[] = []
  try {
    for (const n of await readdir(dir)) {
      if (!n.endsWith(".json")) continue
      try {
        const ref = JSON.parse(await readFile(path.join(dir, n), "utf8")) as SessionRef
        if (ref?.cwd && ref.recordedAt >= cutoff) out.push(ref)
      } catch {
        /* partial write */
      }
    }
  } catch {
    /* no index yet */
  }
  return out
}

async function fileMentions(file: string | undefined, needles: string[]): Promise<string[]> {
  if (!file || needles.length === 0) return []
  try {
    const text = await readFile(file, "utf8")
    return needles.filter((n) => text.includes(n))
  } catch {
    return []
  }
}

/** Prefer a main checkout over agent worktrees when picking the PR's directory. */
const isWorktree = (dir: string) => /\/(\.claude\/worktrees|\.gemini\/antigravity\/worktrees|worktrees)\//.test(dir)

export interface DiscoveryResult {
  added: number
  candidates: number
  directory?: string
}

export async function discoverSessions(ctx: Plugin.Context, pr: PRRecord, files?: PRFile[]): Promise<DiscoveryResult> {
  const cutoff = Date.now() - WINDOW_MS
  const slug = `${pr.owner}/${pr.repo}`.toLowerCase()
  const list = files ?? (await fetchFiles(pr).catch(() => [] as PRFile[]))
  const details = await fetchDetails(pr).catch(() => undefined)
  const head = details?.headRef

  const matches = async (dir: string | undefined) => Boolean(dir && (await remoteSlugs(dir)).has(slug))

  // Candidates per agent, restricted to checkouts of this repo.
  const claude = (await recentClaudeProjects(cutoff)).filter(Boolean)
  const claudeRefs: SessionRef[] = []
  for (const project of claude) {
    if (!(await matches(project.cwd))) continue
    for (const file of project.files) {
      const sessionId = path.basename(file, ".jsonl")
      claudeRefs.push({ agent: "claude-code", sessionId, transcriptPath: file, cwd: project.cwd, recordedAt: (await stat(file)).mtimeMs })
    }
  }
  const agRefs: SessionRef[] = []
  for (const conv of await recentAntigravity(cutoff)) {
    for (const dir of conv.dirs) {
      if (!(await matches(dir))) continue
      agRefs.push({ agent: "antigravity", sessionId: conv.id, transcriptPath: antigravityTranscript(conv.id), cwd: dir, recordedAt: Date.now() })
      break
    }
  }
  const indexed: SessionRef[] = []
  for (const ref of await indexedCwds(cutoff)) if (await matches(ref.cwd)) indexed.push(ref)

  // The PR's local checkout, when not known yet.
  const roots = new Set<string>()
  for (const ref of [...claudeRefs, ...agRefs, ...indexed]) {
    const root = await gitRoot(ref.cwd)
    if (root) roots.add(root)
  }
  if (pr.directory) roots.add(pr.directory)
  const directory = pr.directory ?? [...roots].sort((a, b) => Number(isWorktree(a)) - Number(isWorktree(b)) || a.length - b.length)[0]

  const ocRefs: SessionRef[] = []
  for (const root of roots) {
    try {
      const page = await ctx.session.list({ directory: root, limit: 50 })
      for (const s of (page.data ?? []) as any[]) {
        if (s.id === pr.reviewSessionId || (s.time?.updated ?? 0) < cutoff) continue
        ocRefs.push({ agent: "opencode", sessionId: s.id, cwd: root, recordedAt: s.time?.updated ?? Date.now() })
      }
    } catch {
      /* listing unavailable */
    }
  }

  // De-duplicate candidates; skip sessions already attached.
  const known = new Set(pr.sessions.map(sessionKeyOf))
  const seen = new Set<string>()
  const candidates = [...claudeRefs, ...agRefs, ...ocRefs, ...indexed].filter((r) => {
    const k = sessionKeyOf(r)
    if (known.has(k) || seen.has(k)) return false
    seen.add(k)
    return true
  })

  // Evidence: PR URL mentioned, head branch, edits to PR files.
  const needles = [pr.url, ...(head ? [`"gitBranch":"${head}"`] : [])]
  const added: SessionRef[] = []
  for (const ref of candidates) {
    const evidence: string[] = []
    try {
      let touches
      if (ref.agent === "claude-code") {
        touches = await claudeTouches(ref)
        for (const hit of await fileMentions(ref.transcriptPath, needles)) evidence.push(hit === pr.url ? "mentions PR" : `on branch ${head}`)
      } else if (ref.agent === "antigravity") {
        touches = await antigravityTouches(ref)
        if ((await fileMentions(ref.transcriptPath, [pr.url])).length) evidence.push("mentions PR")
      } else if (ref.agent === "opencode") {
        const session: any = await ctx.session.get({ sessionID: ref.sessionId }).catch(() => undefined)
        if (!session) continue
        touches = await opencodeTouchesCached(ref, session.time?.updated ? String(session.time.updated) : undefined, () =>
          ctx.session.context({ sessionID: ref.sessionId }),
        )
      } else {
        continue
      }
      const map = await mapTouchesToFiles({ ...pr, directory }, list, [{ ref, touches }])
      const edited = map.sessionHits[sessionKeyOf(ref)] ?? 0
      if (edited) evidence.push(`edited ${edited} PR file${edited === 1 ? "" : "s"}`)
    } catch {
      continue
    }
    if (evidence.length) added.push({ ...ref, evidence, discovered: true })
  }

  pr.sessions.push(...added)
  if (directory && !pr.directory) pr.directory = directory
  pr.discoveredAt = Date.now()
  await savePR(pr)
  return { added: added.length, candidates: candidates.length, directory }
}
