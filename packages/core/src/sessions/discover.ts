import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { open, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { codeHostOf, type PRDetails, type PRFile, type PRRecord, type SessionRef } from "@meatfirewall/shared"
import type { Clock, Logger, Store, ToolRunner } from "../ports.ts"
import { mapConcurrent } from "../server/async.ts"
import { ANTIGRAVITY_APP_DIRS, antigravityTouches, antigravityTranscript } from "./antigravity.ts"
import { codexFiles, codexTouches, recentCodexThreads } from "./codex.ts"
import { exportOpencodeSession, listOpencodeSessions, opencodeTouchesCached } from "./opencode.ts"
import { readTranscriptFile, safeTranscriptPath } from "./paths.ts"
import { claudeTouches, gitRoot, mapTouchesToFiles, sessionKeyOf } from "./touches.ts"

/**
 * Session discovery from history: find the authoring sessions of a PR without
 * relying on a capture hook (hook missed it, PR added manually, PR opened from
 * the web UI…).
 *
 * 1. Candidate working directories: Claude project folders, the session index
 *    (Store.listSessions), Antigravity workspaces, Codex threads. Keep those whose git remote
 *    points to the PR's repo.
 * 2. In those, sessions active within the 14-day window (older sessions ignored).
 * 3. Attach a session when there is evidence it worked on this PR: it mentions
 *    the PR URL, ran on the PR's head branch (Claude and Codex record it), or
 *    edited files the PR changes.
 */

export const WINDOW_MS = 14 * 24 * 3600 * 1000

/** "host/owner/repo" (lowercase) from the address of a remote (https, ssh or git@). */
export function repoSlug(remote: string): string | undefined {
  const address = remote
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/.exec(address) ?? /^[^@/\s]+@([^/:\s]+):\/*(.+)$/.exec(address)
  return m && /^[\w.-]+(?:\/[\w.-]+)+$/.test(m[2]!) ? `${m[1]}/${m[2]}`.toLowerCase() : undefined
}
/** The same for a pull request. */
export const slugOf = (pr: Pick<PRRecord, "url" | "owner" | "repo">): string =>
  `${codeHostOf(pr.url).host}/${pr.owner}/${pr.repo}`.toLowerCase()

/** Every repository any remote of the checkout at `dir` points to (origin, upstream, forks). */
async function remoteSlugs(tools: ToolRunner, dir: string, cache: Map<string, Set<string>>): Promise<Set<string>> {
  const hit = cache.get(dir)
  if (hit) return hit
  const out = new Set<string>()
  if (existsSync(dir)) {
    try {
      const { stdout } = await tools.run("git", ["remote", "-v"], { cwd: dir, timeoutMs: 5000 })
      for (const line of stdout.split("\n")) {
        const slug = repoSlug(line.split(/\s+/)[1] ?? "")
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
    const m = buf
      .subarray(0, bytesRead)
      .toString("utf8")
      .match(/"cwd":"((?:[^"\\]|\\.)*)"/)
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
  files: { file: string; mtime: number }[]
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
  const candidates = await mapConcurrent(dirs, 8, async (d): Promise<ClaudeCandidate | undefined> => {
    const dir = path.join(base, d)
    let names: string[] = []
    try {
      names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"))
    } catch {
      return undefined
    }
    const stated = await mapConcurrent(names, 8, async (n) => {
      const file = path.join(dir, n)
      try {
        const s = await stat(file)
        return s.mtimeMs >= cutoff ? { file, mtime: s.mtimeMs } : undefined
      } catch {
        /* vanished */
        return undefined
      }
    })
    const recent = stated.filter((r): r is { file: string; mtime: number } => r !== undefined)
    if (recent.length === 0) return undefined
    recent.sort((a, b) => b.mtime - a.mtime)
    const newest = recent[0]
    if (!newest) return undefined
    const cwd = await claudeCwd(newest.file)
    return cwd ? { cwd, files: recent } : undefined
  })
  return candidates.filter((c): c is ClaudeCandidate => c !== undefined)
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
          .flatMap((u) => {
            try {
              return [decodeURIComponent(u.slice("file://".length))]
            } catch {
              return []
            }
          })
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

async function fileMentions(file: string | undefined, needles: RegExp[], preloaded?: string): Promise<boolean[]> {
  if (needles.length === 0) return []
  if (preloaded !== undefined) return needles.map((n) => n.test(preloaded))
  if (!file) return []
  const text = await readTranscriptFile(file)
  return text === undefined ? [] : needles.map((n) => n.test(text))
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
  const slug = slugOf(pr)
  const head = details?.headRef ?? pr.branch

  const matches = async (dir: string | undefined) => Boolean(dir && (await remoteSlugs(tools, dir, slugCache)).has(slug))

  // Candidates per agent, restricted to checkouts of this repo.
  const claude = await recentClaudeProjects(cutoff, homeDir)
  const claudeRefs: SessionRef[] = []
  const claudeMatches = await mapConcurrent(claude, 6, (project) => matches(project.cwd))
  claude.forEach((project, i) => {
    if (!claudeMatches[i]) return
    for (const { file, mtime } of project.files) {
      claudeRefs.push({
        agent: "claude-code",
        sessionId: path.basename(file, ".jsonl"),
        transcriptPath: file,
        cwd: project.cwd,
        recordedAt: mtime,
      })
    }
  })

  const agConvs = recentAntigravity(cutoff, homeDir)
  const agFound = await mapConcurrent(agConvs, 6, async (conv): Promise<SessionRef | undefined> => {
    for (const dir of conv.dirs) {
      if (!(await matches(dir))) continue
      return {
        agent: "antigravity",
        sessionId: conv.id,
        transcriptPath: antigravityTranscript(conv.id, undefined, homeDir),
        cwd: dir,
        recordedAt: now,
      }
    }
    return undefined
  })
  const agRefs = agFound.filter((r): r is SessionRef => r !== undefined)

  // Codex notes the remote itself, which still names the repo once its worktree is gone.
  const threads = await recentCodexThreads(cutoff, homeDir)
  const codexMatches = await mapConcurrent(threads, 6, async (t) => repoSlug(t.repositoryUrl ?? "") === slug || matches(t.cwd))
  const codexThreads = threads.filter((_, i) => codexMatches[i])
  const codexBranch = new Map(codexThreads.map((t) => [t.id, t.branch]))
  const codexRefs = codexThreads.map((t): SessionRef => ({
    agent: "codex",
    sessionId: t.id,
    transcriptPath: t.file,
    cwd: t.cwd,
    recordedAt: t.mtime,
  }))

  const storedSessions = store.listSessions({ since: cutoff })
  const storedMatches = await mapConcurrent(storedSessions, 6, (ref) => matches(ref.cwd))
  const indexed = storedSessions.filter((_, i) => storedMatches[i])

  // The PR's local checkout, when not known yet.
  const roots = new Set<string>()
  const uniqueCwds = [
    ...new Set([...claudeRefs, ...agRefs, ...codexRefs, ...indexed].map((r) => r.cwd).filter((c): c is string => Boolean(c))),
  ]
  for (const root of await mapConcurrent(uniqueCwds, 6, (cwd) => gitRoot(tools, cwd, rootCache))) {
    if (root) roots.add(root)
  }
  const validPrDir = pr.directory && (await matches(pr.directory)) ? pr.directory : undefined
  if (validPrDir) roots.add(validPrDir)
  const directory = validPrDir ?? [...roots].sort((a, b) => Number(isWorktree(a)) - Number(isWorktree(b)) || a.length - b.length)[0]

  const ocRefs: SessionRef[] = []
  const ocUpdated = new Map<string, number>()
  const ocLists = await mapConcurrent([...roots], 4, async (root) => ({
    root,
    listed: await listOpencodeSessions(tools, root, 50, logger),
  }))
  for (const { root, listed } of ocLists) {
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
  const candidates = [...claudeRefs, ...agRefs, ...codexRefs, ...ocRefs, ...indexed].filter((r) => {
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
  const evaluated = await mapConcurrent(candidates, 6, async (ref): Promise<SessionRef | undefined> => {
    const evidence: string[] = []
    try {
      let touches
      if (ref.agent === "claude-code") {
        let rawText: string | undefined
        touches = await claudeTouches(
          ref,
          store,
          (raw) => {
            rawText = raw
          },
          homeDir,
        )
        const safePath = safeTranscriptPath("claude-code", ref.transcriptPath, homeDir, { mustExist: true, sessionId: ref.sessionId })
        const [mentions, onBranch] = await fileMentions(safePath, needles, rawText)
        if (mentions) evidence.push("mentions PR")
        if (onBranch) evidence.push(`on branch ${branch}`)
      } else if (ref.agent === "antigravity") {
        let rawText: string | undefined
        touches = await antigravityTouches(ref, store, homeDir, {
          onMainRead: (raw) => {
            rawText = raw
          },
        })
        const safePath = antigravityTranscript(ref.sessionId, ref.transcriptPath, homeDir)
        if ((await fileMentions(safePath, [url], rawText))[0]) evidence.push("mentions PR")
      } else if (ref.agent === "codex") {
        touches = await codexTouches(ref, store, homeDir)
        const files = await codexFiles(ref.sessionId, homeDir)
        const mentions = await mapConcurrent(files, 2, async (file) => (await fileMentions(file, [url]))[0])
        if (mentions.some(Boolean)) evidence.push("mentions PR")
        if (branch && codexBranch.get(ref.sessionId) === branch) evidence.push(`on branch ${branch}`)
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
          if (!exported) return undefined
          const sig = exported.info?.time?.updated ? String(exported.info.time.updated) : undefined
          touches = await opencodeTouchesCached(ref, sig, async () => exported.messages, store)
        }
      } else {
        return undefined
      }
      const map = await mapTouchesToFiles(tools, { ...pr, directory }, files, [{ ref, touches }], rootCache)
      const edited = map.sessionHits[sessionKeyOf(ref)] ?? 0
      if (edited) evidence.push(`edited ${edited} PR file${edited === 1 ? "" : "s"}`)
    } catch {
      return undefined
    }
    return evidence.length ? { ...ref, evidence, discovered: true } : undefined
  })
  const added = evaluated.filter((r): r is SessionRef => r !== undefined)

  return { sessions: added, directory, candidates: candidates.length }
}
