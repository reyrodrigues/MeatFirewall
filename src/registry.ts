import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { watch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { AgentKind, FileTouch, PRRecord, SessionRef } from "./types.ts"
import { parsePRUrl, prId } from "./detect.ts"

/**
 * Disk-backed registry shared by every OpenCode server instance (CLI service and
 * Desktop's own server) and by the standalone Claude Code hook script.
 *
 * Layout:
 *   <home>/prs/<id>.json        PR records
 *   <home>/sessions/<key>.json  session index (SessionStart hooks)
 *   <home>/cache/<id>/          gh fetch cache
 *   <home>/touches/<key>.json   per-session file-touch cache (derived from transcripts)
 */
export function registryHome(): string {
  return process.env.MEATFIREWALL_HOME || path.join(homedir(), ".local", "share", "meatfirewall")
}

const prsDir = () => path.join(registryHome(), "prs")
const sessionsDir = () => path.join(registryHome(), "sessions")
export const cacheDir = (id: string) => path.join(registryHome(), "cache", id)

async function atomicWrite(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2))
  await rename(tmp, file)
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return undefined
  }
}

export async function listPRs(): Promise<PRRecord[]> {
  let names: string[] = []
  try {
    names = await readdir(prsDir())
  } catch {
    return []
  }
  const records: PRRecord[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const record = await readJson<PRRecord>(path.join(prsDir(), name))
    if (record?.id && record.url) records.push(record)
  }
  return records.sort((a, b) => b.createdAt - a.createdAt)
}

export async function getPR(id: string): Promise<PRRecord | undefined> {
  return readJson<PRRecord>(path.join(prsDir(), `${id}.json`))
}

export async function savePR(record: PRRecord): Promise<void> {
  record.updatedAt = Date.now()
  await atomicWrite(path.join(prsDir(), `${record.id}.json`), record)
}

export async function removePR(id: string): Promise<void> {
  await rm(path.join(prsDir(), `${id}.json`), { force: true })
  await rm(cacheDir(id), { recursive: true, force: true })
}

function sessionKey(ref: Pick<SessionRef, "agent" | "sessionId">): string {
  return `${ref.agent}-${ref.sessionId}`.replace(/[^A-Za-z0-9_.-]/g, "_")
}

/** Record a session seen by a SessionStart-style hook, for multi-session association. */
export async function recordSession(ref: SessionRef): Promise<void> {
  await atomicWrite(path.join(sessionsDir(), `${sessionKey(ref)}.json`), ref)
}

export async function sessionsForCwd(cwd: string, maxAgeMs = 14 * 24 * 3600 * 1000): Promise<SessionRef[]> {
  let names: string[] = []
  try {
    names = await readdir(sessionsDir())
  } catch {
    return []
  }
  const out: SessionRef[] = []
  const cutoff = Date.now() - maxAgeMs
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const ref = await readJson<SessionRef>(path.join(sessionsDir(), name))
    if (ref?.cwd === cwd && ref.recordedAt >= cutoff) out.push(ref)
  }
  return out.sort((a, b) => b.recordedAt - a.recordedAt)
}

const touchesDir = () => path.join(registryHome(), "touches")

export interface CachedTouches {
  /** Transcript signature; the cache is valid while it matches. */
  sig: string
  touches: FileTouch[]
}

/** Per-session file-touch cache (derived from transcripts; safe to delete). */
export async function readCachedTouches(ref: Pick<SessionRef, "agent" | "sessionId">): Promise<CachedTouches | undefined> {
  return readJson<CachedTouches>(path.join(touchesDir(), `${sessionKey(ref)}.json`))
}

export async function writeCachedTouches(ref: Pick<SessionRef, "agent" | "sessionId">, data: CachedTouches): Promise<void> {
  await atomicWrite(path.join(touchesDir(), `${sessionKey(ref)}.json`), data)
}

export interface RegisterInput {
  url: string
  agent: AgentKind
  directory?: string
  branch?: string
  session?: SessionRef
  /** Attach other indexed sessions from the same working directory. */
  associate?: boolean
}

/** Register (or merge into) a PR record. Returns the stored record. */
export async function registerPR(input: RegisterInput): Promise<PRRecord | undefined> {
  const parsed = parsePRUrl(input.url)
  if (!parsed) return undefined
  const id = prId(parsed.owner, parsed.repo, parsed.number)
  const existing = await getPR(id)
  const now = Date.now()
  const record: PRRecord = existing ?? {
    id,
    url: input.url,
    owner: parsed.owner,
    repo: parsed.repo,
    number: parsed.number,
    agent: input.agent,
    directory: input.directory,
    branch: input.branch,
    sessions: [],
    createdAt: now,
    updatedAt: now,
  }
  if (input.directory && !record.directory) record.directory = input.directory
  if (input.branch && !record.branch) record.branch = input.branch

  const candidates: SessionRef[] = []
  if (input.session) candidates.push(input.session)
  if (input.associate !== false && input.directory) {
    candidates.push(...(await sessionsForCwd(input.directory)))
  }
  for (const ref of candidates) {
    const found = record.sessions.find((s) => s.agent === ref.agent && s.sessionId === ref.sessionId)
    if (found) {
      // Refresh transcript path / recency.
      if (ref.transcriptPath) found.transcriptPath = ref.transcriptPath
      found.recordedAt = Math.max(found.recordedAt, ref.recordedAt)
    } else {
      record.sessions.push(ref)
    }
  }
  await savePR(record)
  return record
}

/** Watch the PR directory; fires (debounced) when records appear or change. */
export function watchPRs(cb: () => void): FSWatcher | undefined {
  try {
    mkdir(prsDir(), { recursive: true }).catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    const watcher = watch(prsDir(), () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(cb, 150)
    })
    watcher.on("error", () => {})
    return watcher
  } catch {
    return undefined
  }
}