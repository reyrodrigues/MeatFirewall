import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { open, readFile, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { PRDetails, PRFile, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { Clock, Logger, Store, ToolRunner } from "../ports.ts"
import { ANTIGRAVITY_APP_DIRS, antigravityTouches, antigravityTranscript } from "./antigravity.ts"
import { exportOpencodeSession, listOpencodeSessions, opencodeTouchesCached } from "./opencode.ts"
import { claudeTouches, gitRoot, mapTouchesToFiles, sessionKeyOf } from "./touches.ts"

/**
 * Session discovery from history: find the authoring sessions of a PR without
 * relying on a capture hook (hook missed it, PR added manually, PR opened from
 * the web UI…).
 *
 * 1. Candidate working directories: Claude project folders, the session index
 *    (Store.listSessions), Antigravity workspaces. Keep those whose git remote
 *    points to the PR's GitHub repo.
 * 2. In those, sessions active within the 14-day window (older sessions ignored).
 * 3. Attach a session when there is evidence it worked on this PR: it mentions
 *    the PR URL, ran on the PR's head branch (Claude records `gitBranch`), or
 *    edited files the PR changes.
 */

export const WINDOW_MS = 14 * 24 * 3600 * 1000

/** "owner/repo" (lowercase) from a GitHub remote URL (https, ssh or git@). */
export function githubSlug(remote: string): string | undefined {
  const m = remote.trim().match(/github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/)
  return m && m[1] && m[2] ? `${m[1]}/${m[2]}`.toLowerCase() : undefined
}

/** Every GitHub repo any remote of the checkout at `dir` points to (origin, upstream, forks). */
async function remoteSlugs(tools: ToolRunner, dir: string, cache: Map<string, Set<string>>): Promise<Set<string>> {
  const hit = cache.get(dir)
  if (hit) return hit
  const out = new Set<string>()
  if (existsSync(dir)) {
    try {
      const { stdout } = await tools.run("git", ["remote", "-v"], { cwd: dir, timeoutMs: 5000 })
      for (const line of stdout.split("\n")) {
        const slug = githubSlug(line.split(/\s+/)[1] ?? "")
        if (slug) out.add(slug)
      }
    } catch {
      /* not a repo */
    }
  }
  // Nothing found is not remembered: the folder or remote may appear later.
  if (out.size) cache.set(dir, out)
  return out
}

/** First `cwd` recorded in a Claude transcript (read from its head only). */
async function claudeCwd(file: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(file, "r")
    const buf = Buffer.alloc(256 * 1024)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const m = buf.subarray(0, bytesRead).toString("utf8").match(/"cwd":"((?:[^"\\]|\\.)*)"/)
    if (!m || m[1] === undefined) return undefined
    const decoded: unknown = JSON.parse(`"${m[1]}"`)
    return typeof decoded === "string" ? decoded : undefined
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
async function recentClaudeProjects(cutoff: number, homeDir: string): Promise<ClaudeCandidate[]> {
  const base = path.join(homeDir, ".claude", "projects")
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
    const newest = recent[0]
    if (!newest) continue
    const cwd = await claudeCwd(newest.file)
    if (cwd) out.push({ cwd, files: recent.map((r) => r.file) })
  }
  return out
}

interface AgSummaryRow {
  id: string | null
  uris: string | null
}

/** Recent root Antigravity conversations with their workspace folders (read-only via bun:sqlite). */
function recentAntigravity(cutoff: number, homeDir: string): { id: string; dirs: string[] }[] {
  const out: { id: string; dirs: string[] }[] = []
  const since = new Date(cutoff).toISOString().replace("T", " ").slice(0, 19)
  const gemini = path.join(homeDir, ".gemini")
  for (const app of ANTIGRAVITY_APP_DIRS) {
    const dbPath = path.join(gemini, app, "conversation_summaries.db")
    if (!existsSync(dbPath)) continue
    let db: Database | undefined
    try {
      db = new Database(dbPath, { readonly: true })
      const rows = db
        .query<AgSummaryRow, { $since: string }>(
          `SELECT conversation_id AS id, workspace_uris AS uris
           FROM conversation_summaries
           WHERE parent_conversation_id = '' AND last_modified_time >= $since;`,
        )
        .all({ $since: since })
      for (const row of rows) {
        if (!row.id || !row.uris) continue
        let uris: unknown = []
        try {
          uris = JSON.parse(row.uris)
        } catch {
          /* malformed */
        }
        if (!Array.isArray(uris)) continue
        const dirs = uris
          .filter((u): u is string => typeof u === "string" && u.startsWith("file://"))
          .map((u) => decodeURIComponent(u.slice("file://".length)))
        if (dirs.length) out.push({ id: row.id, dirs })
      }
    } catch {
      /* db missing, locked, or schema mismatch */
    } finally {
      db?.close()
    }
  }
  return out
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** The PR's address, not one that merely starts with it (`/pull/1` in `/pull/12`). */
const urlNeedle = (url: string) => new RegExp(`${escape(url)}(?!\\d)`)

async function fileMentions(file: string | undefined, needles: RegExp[]): Promise<boolean[]> {
  if (!file || needles.length === 0) return []
  try {
    const text = await readFile(file, "utf8")
    return needles.map((n) => n.test(text))
  } catch {
    return []
  }
}

/** The branch `origin/HEAD` points to in the checkout, when git knows it. */
async function defaultBranch(tools: ToolRunner, dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await tools.run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir, timeoutMs: 5000 })
    return stdout.trim().replace(/^origin\//, "") || undefined
  } catch {
    return undefined
  }
}

/** Prefer a main checkout over agent worktrees when picking the PR's directory. */
const isWorktree = (dir: string) => /\/(\.claude\/worktrees|\.gemini\/antigravity\/worktrees|worktrees)\//.test(dir)

export interface DiscoverDeps {
  store: Pick<Store, "listSessions" | "getTouches" | "putTouches">
  tools: ToolRunner
  clock: Clock
  logger?: Logger
  homeDir?: string
  rootCache?: Map<string, string | null>
  slugCache?: Map<string, Set<string>>
}

export async function discoverSessions(
  deps: DiscoverDeps,
  pr: PRRecord,
  files: PRFile[],
  details?: PRDetails,
): Promise<{ sessions: SessionRef[]; directory?: string; candidates: number }> {
  const { store, tools, clock, logger } = deps
  const homeDir = deps.homeDir ?? homedir()
  const rootCache = deps.rootCache ?? new Map<string, string | null>()
  const slugCache = deps.slugCache ?? new Map<string, Set<string>>()

  const now = clock.now()
  const cutoff = now - WINDOW_MS
  const slug = `${pr.owner}/${pr.repo}`.toLowerCase()
  const head = details?.headRef ?? pr.branch

  const matches = async (dir: string | undefined) => Boolean(dir && (await remoteSlugs(tools, dir, slugCache)).has(slug))

  // Candidates per agent, restricted to checkouts of this repo.
  const claude = await recentClaudeProjects(cutoff, homeDir)
  const claudeRefs: SessionRef[] = []
  for (const project of claude) {
    if (!(await matches(project.cwd))) continue
    for (const file of project.files) {
      const sessionId = path.basename(file, ".jsonl")
      try {
        const s = await stat(file)
        claudeRefs.push({ agent: "claude-code", sessionId, transcriptPath: file, cwd: project.cwd, recordedAt: s.mtimeMs })
      } catch {
        /* vanished */
      }
    }
  }

  const agRefs: SessionRef[] = []
  for (const conv of recentAntigravity(cutoff, homeDir)) {
    for (const dir of conv.dirs) {
      if (!(await matches(dir))) continue
      agRefs.push({
        agent: "antigravity",
        sessionId: conv.id,
        transcriptPath: antigravityTranscript(conv.id, undefined, homeDir),
        cwd: dir,
        recordedAt: now,
      })
      break
    }
  }

  const indexed: SessionRef[] = []
  for (const ref of store.listSessions({ since: cutoff })) {
    if (await matches(ref.cwd)) indexed.push(ref)
  }

  // The PR's local checkout, when not known yet.
  const roots = new Set<string>()
  for (const ref of [...claudeRefs, ...agRefs, ...indexed]) {
    const root = await gitRoot(tools, ref.cwd, rootCache)
    if (root) roots.add(root)
  }
  if (pr.directory) roots.add(pr.directory)
  const directory =
    pr.directory ?? [...roots].sort((a, b) => Number(isWorktree(a)) - Number(isWorktree(b)) || a.length - b.length)[0]

  const ocRefs: SessionRef[] = []
  const ocUpdated = new Map<string, number>()
  for (const root of roots) {
    const listed = await listOpencodeSessions(tools, root, 50, logger)
    for (const s of listed) {
      const updated = s.updated ?? s.created ?? 0
      if (updated < cutoff) continue
      ocUpdated.set(s.id, updated)
      ocRefs.push({ agent: "opencode", sessionId: s.id, cwd: s.directory ?? root, recordedAt: updated || now })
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
  // A head branch such as `main` (usual for forks) is where unrelated work happens too.
  let branch = head && head !== details?.baseRef && head !== "main" && head !== "master" ? head : undefined
  if (branch && directory && (await defaultBranch(tools, directory)) === branch) branch = undefined
  const url = urlNeedle(pr.url)
  const needles = [url, ...(branch ? [new RegExp(escape(`"gitBranch":"${branch}"`))] : [])]
  const added: SessionRef[] = []
  for (const ref of candidates) {
    const evidence: string[] = []
    try {
      let touches
      if (ref.agent === "claude-code") {
        touches = await claudeTouches(ref, store)
        const [mentions, onBranch] = await fileMentions(ref.transcriptPath, needles)
        if (mentions) evidence.push("mentions PR")
        if (onBranch) evidence.push(`on branch ${branch}`)
      } else if (ref.agent === "antigravity") {
        touches = await antigravityTouches(ref, store, homeDir)
        if ((await fileMentions(ref.transcriptPath, [url]))[0]) evidence.push("mentions PR")
      } else if (ref.agent === "opencode") {
        const knownUpdated = ocUpdated.get(ref.sessionId)
        if (knownUpdated) {
          touches = await opencodeTouchesCached(
            ref,
            String(knownUpdated),
            async () => {
              const exported = await exportOpencodeSession(tools, ref.sessionId, logger)
              if (!exported) throw new Error("opencode session export failed")
              return exported.messages
            },
            store,
          )
        } else {
          const exported = await exportOpencodeSession(tools, ref.sessionId, logger)
          if (!exported) continue
          const sig = exported.info?.time?.updated ? String(exported.info.time.updated) : undefined
          touches = await opencodeTouchesCached(ref, sig, async () => exported.messages, store)
        }
      } else {
        continue
      }
      const map = await mapTouchesToFiles(tools, { ...pr, directory }, files, [{ ref, touches }], rootCache)
      const edited = map.sessionHits[sessionKeyOf(ref)] ?? 0
      if (edited) evidence.push(`edited ${edited} PR file${edited === 1 ? "" : "s"}`)
    } catch {
      continue
    }
    if (evidence.length) added.push({ ...ref, evidence, discovered: true })
  }

  return { sessions: added, directory, candidates: candidates.length }
}
