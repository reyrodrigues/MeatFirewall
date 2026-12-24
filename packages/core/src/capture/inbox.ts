/**
 * The inbox: hook scripts and the OpenCode shim drop one JSON file per event, and this
 * turns them into sessions and PRs. Everything in the folder is untrusted. A file is
 * deleted only once its event is stored, so reprocessing must be (and is) harmless.
 */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs"
import path from "node:path"
import type { AgentKind, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { Clock, EventBus, Logger, Store, ToolRunner } from "../ports.ts"
import { parseStrictPRUrl, type ParsedPR } from "./detect.ts"
import { BadEvent, SESSION_MAX_AGE_MS, normalizeEvent, type CaptureEvent } from "./events.ts"
import { assertSafeHome } from "./guard.ts"
import { antigravityTranscript, headFlag, resolvePRUrl } from "./resolve.ts"
import { githubSlug } from "../sessions/discover.ts"
import { safeTranscriptPath } from "../sessions/paths.ts"

export type CaptureStore = Pick<
  Store,
  "getPR" | "listPRs" | "putPR" | "updatePR" | "recordSession" | "listSessions" | "latestSessionByAgent"
>

export interface InboxDeps {
  /** The app's data folder. */
  home: string
  /** The person's home folder, for agents' own files. Never read from the environment here. */
  userHome: string
  store: CaptureStore
  events: EventBus
  logger: Logger
  clock: Clock
  tools?: ToolRunner
  scanIntervalMs?: number
}

export interface Inbox {
  readonly dir: string
  readonly failedDir: string
  /** Scans now, then on file events and at intervals. */
  start(): Promise<void>
  stop(): Promise<void>
  /** One pass. Calls are serialised; a pass another process is running is left to it. Never rejects. */
  drain(): Promise<void>
  /** True once a test event with this nonce has been processed, by any process. */
  acknowledged(nonce: string): boolean
}

export const MAX_EVENT_BYTES = 5 * 1024 * 1024
export const MAX_INBOX_FILES = 2000
export const MAX_FAILED_FILES = 100
const MAX_PER_PASS = 500
const MAX_NEW_PRS_PER_PASS = 25
const MAX_GH_LOOKUPS_PER_PASS = 20
const MAX_PR_SESSIONS = 200
const STALE_LOCK_MS = 2 * 60_000
const STALE_TMP_MS = 60 * 60_000
/** Waits before retrying a PR that could not be resolved; after the last it is set aside. */
export const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000]

const code = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return code(err) === "EPERM"
  }
}

/** Reads a regular file of bounded size without following links or blocking on a pipe. */
function readEvent(file: string): string {
  const stat = lstatSync(file)
  if (!stat.isFile()) throw new BadEvent("not a regular file")
  if (stat.size > MAX_EVENT_BYTES) throw new BadEvent("file is too large")
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > MAX_EVENT_BYTES) throw new BadEvent("not a small regular file")
    const buffer = Buffer.alloc(opened.size)
    let read = 0
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read)
      if (n === 0) break
      read += n
    }
    return buffer.toString("utf8", 0, read)
  } finally {
    closeSync(fd)
  }
}

const sessionKey = (s: SessionRef) => `${s.agent}:${s.sessionId}`

/** Adds sessions not yet listed. Returns undefined when nothing would change. */
function mergePR(pr: PRRecord, sessions: SessionRef[], extra: { directory?: string; branch?: string }, now: number): PRRecord | undefined {
  const next = pr.sessions.map((s) => ({ ...s }))
  const byKey = new Map(next.map((s) => [sessionKey(s), s]))
  let changed = false
  for (const ref of sessions) {
    const found = byKey.get(sessionKey(ref))
    if (found) {
      if (ref.transcriptPath && ref.transcriptPath !== found.transcriptPath) {
        found.transcriptPath = ref.transcriptPath
        changed = true
      }
      found.recordedAt = Math.max(found.recordedAt, ref.recordedAt)
    } else if (next.length < MAX_PR_SESSIONS) {
      const added = { ...ref }
      next.push(added)
      byKey.set(sessionKey(ref), added)
      changed = true
    }
  }
  const directory = pr.directory ?? extra.directory
  const branch = pr.branch ?? extra.branch
  if (directory !== pr.directory || branch !== pr.branch) changed = true
  if (!changed) return undefined
  return { ...pr, sessions: next, ...(directory ? { directory } : {}), ...(branch ? { branch } : {}), updatedAt: now }
}

export function createInbox(deps: InboxDeps): Inbox {
  const { home, userHome, store, events, logger, clock, tools } = deps
  assertSafeHome(home, userHome)
  const dir = path.join(home, "inbox")
  const failedDir = path.join(dir, "failed")
  const lockFile = path.join(dir, ".lock")
  const retries = new Map<string, { attempts: number; next: number }>()
  let chain: Promise<void> = Promise.resolve()
  let watcher: FSWatcher | undefined
  let interval: ReturnType<typeof setInterval> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  /** Cancels the `gh` lookup that is running when the app closes. */
  let lookups = new AbortController()

  const ensureDirs = () => {
    mkdirSync(failedDir, { recursive: true, mode: 0o700 })
    for (const d of [dir, failedDir]) {
      if (lstatSync(d).isSymbolicLink()) throw new Error("the inbox is a symbolic link")
      chmodSync(d, 0o700)
    }
  }

  const lock = (): boolean => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 })
        return true
      } catch (err) {
        if (code(err) !== "EEXIST") throw err
      }
      try {
        const owner = Number(readFileSync(lockFile, "utf8"))
        const age = Date.now() - statSync(lockFile).mtimeMs
        if (age < STALE_LOCK_MS && (!owner || alive(owner))) return false
        // Only one contender's rename succeeds.
        const stale = `${lockFile}.stale-${process.pid}`
        renameSync(lockFile, stale)
        rmSync(stale, { force: true })
      } catch (err) {
        if (code(err) !== "ENOENT") throw err
      }
    }
    return false
  }

  const reject = (name: string, reason: string) => {
    logger.warn("capture: event set aside", { file: name, reason })
    retries.delete(name)
    const from = path.join(dir, name)
    const to = path.join(failedDir, name)
    try {
      renameSync(from, to)
      if (lstatSync(to).isFile()) {
        chmodSync(to, 0o600)
        utimesSync(to, new Date(), new Date())
      }
    } catch {
      rmSync(from, { recursive: true, force: true })
    }
  }

  const age = (file: string): number => {
    try {
      return lstatSync(file).mtimeMs
    } catch {
      return 0
    }
  }

  const prune = () => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name)
      if (
        (name.startsWith(".tmp.") || name.startsWith(".test-ack-") || name.startsWith(".lock.stale-")) &&
        Date.now() - age(file) > STALE_TMP_MS
      ) {
        rmSync(file, { force: true })
      }
    }
    const failed = readdirSync(failedDir)
    if (failed.length > MAX_FAILED_FILES) {
      failed
        .map((name) => ({ name, at: age(path.join(failedDir, name)) }))
        .sort((a, b) => a.at - b.at)
        .slice(0, failed.length - MAX_FAILED_FILES)
        .forEach((f) => rmSync(path.join(failedDir, f.name), { recursive: true, force: true }))
    }
  }

  /** Session starts first, so a PR event can pick up sessions recorded in the same folder. */
  const pending = (): string[] => {
    let all = readdirSync(dir)
      .filter((n) => n.endsWith(".json") && !n.startsWith("."))
      .map((name) => ({ name, at: age(path.join(dir, name)), session: name.startsWith("s.") }))
      .sort((a, b) => Number(b.session) - Number(a.session) || a.at - b.at)
    if (all.length > MAX_INBOX_FILES) {
      // Over the bound: drop the oldest, session starts first.
      const excess = all.length - MAX_INBOX_FILES
      for (const f of all.slice(0, excess)) rmSync(path.join(dir, f.name), { recursive: true, force: true })
      logger.warn("capture: inbox over its limit, oldest events dropped", { dropped: excess })
      all = all.slice(excess)
    }
    return all.map((f) => f.name)
  }

  const withTranscript = (ref: SessionRef): SessionRef => {
    let transcriptPath: string | undefined
    if (ref.agent === "antigravity") transcriptPath = antigravityTranscript(userHome, ref.sessionId, ref.transcriptPath)
    else if (ref.agent === "claude-code")
      transcriptPath = safeTranscriptPath("claude-code", ref.transcriptPath, userHome, { sessionId: ref.sessionId })
    if (transcriptPath) return { ...ref, transcriptPath }
    if (ref.transcriptPath === undefined) return ref
    const { transcriptPath: _, ...rest } = ref
    return rest
  }

  const matchesRepo = async (dir: string, owner: string, repo: string): Promise<boolean> => {
    if (!tools || !existsSync(dir)) return false
    try {
      const { stdout } = await tools.run("git", ["remote", "-v"], {
        cwd: dir,
        timeoutMs: 5000,
        maxBytes: 64 * 1024,
        signal: lookups.signal,
      })
      const want = `${owner}/${repo}`.toLowerCase()
      return stdout.split("\n").some((line) => githubSlug(line.split(/\s+/)[1] ?? "") === want)
    } catch {
      return false
    }
  }

  /** Synchronous throughout, so nothing else in this process interleaves with read-then-write. */
  const register = (
    pr: ParsedPR,
    agent: AgentKind,
    at: number,
    own: SessionRef[],
    extra: { directory?: string; branch?: string },
  ): { id: string; changed: boolean; created: boolean } => {
    const now = clock.now()
    const sessions = own.map(withTranscript)
    for (const ref of sessions) store.recordSession(ref)
    if (extra.directory) sessions.push(...store.listSessions({ since: now - SESSION_MAX_AGE_MS, cwd: extra.directory }))

    // GitHub ignores case in names, and ids do not tell `a-b/c` from `a/b-c`: compare the parts.
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    const existing = store.listPRs().find((p) => p.number === pr.number && same(p.owner, pr.owner) && same(p.repo, pr.repo))
    if (!existing) {
      if (store.getPR(pr.id)) throw new BadEvent("another pull request already uses this name")
      const fresh: PRRecord = { ...pr, agent, sessions: [], createdAt: at, updatedAt: now }
      store.putPR(mergePR(fresh, sessions, extra, now) ?? fresh)
      return { id: pr.id, changed: true, created: true }
    }
    if (!mergePR(existing, sessions, extra, now)) return { id: existing.id, changed: false, created: false }
    store.updatePR(existing.id, (current) => mergePR(current, sessions, extra, now) ?? current)
    return { id: existing.id, changed: true, created: false }
  }

  /** Returns true when a PR was added or gained a session. Throws BadEvent, or whatever the store throws. */
  const handle = async (name: string, event: CaptureEvent, budget: { newPRs: number; ghLookups: number }): Promise<boolean> => {
    const done = () => {
      rmSync(path.join(dir, name), { force: true })
      retries.delete(name)
    }
    if (event.kind === "ignore") {
      done()
      return false
    }
    if (event.kind === "test") {
      writeFileSync(path.join(dir, `.test-ack-${event.nonce}`), "", { mode: 0o600 })
      done()
      return false
    }
    if (event.kind === "session") {
      store.recordSession(withTranscript(event.ref))
      done()
      return false
    }
    let url: string
    let sessions: SessionRef[]
    let extra: { directory?: string; branch?: string }
    if (event.kind === "pr-command") {
      // Keep the session even if the PR cannot be resolved yet.
      if (event.ref) store.recordSession(withTranscript(event.ref))
      if (budget.ghLookups >= MAX_GH_LOOKUPS_PER_PASS) {
        return false
      }
      let ranGh = false
      const meteredTools = tools
        ? {
            ...tools,
            run: ((tool, args, opts) => {
              if (tool === "gh") {
                ranGh = true
                budget.ghLookups++
              }
              return tools.run(tool, args, opts)
            }) as ToolRunner["run"],
          }
        : undefined
      const found = await resolvePRUrl(event, { tools: meteredTools, userHome, signal: lookups.signal })
      if (ranGh && budget.ghLookups === MAX_GH_LOOKUPS_PER_PASS) {
        logger.warn("capture: GitHub lookup budget reached for this pass", { limit: MAX_GH_LOOKUPS_PER_PASS })
      }
      // Cancelled, not answered: the event stays for next time.
      if (lookups.signal.aborted) return false
      if (found === "none") {
        done()
        return false
      }
      if (found === "retry") {
        const attempts = (retries.get(name)?.attempts ?? 0) + 1
        // Attempts are counted per run of the app, so age bounds them across restarts.
        if (attempts > RETRY_DELAYS_MS.length || clock.now() - event.at > SESSION_MAX_AGE_MS)
          reject(name, "no pull request could be found for `gh pr create`")
        else retries.set(name, { attempts, next: clock.now() + RETRY_DELAYS_MS[attempts - 1]! })
        return false
      }
      url = found.url
      sessions = [...(event.ref ? [event.ref] : []), ...event.related]
      extra = { directory: event.cwd, branch: headFlag(event.command) ?? event.branch }
    } else {
      url = event.url
      sessions = event.sessions
      extra = { directory: event.directory }
    }
    const pr = parseStrictPRUrl(url)
    if (!pr) throw new BadEvent("not a GitHub pull request URL")
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    const isNew = !store.listPRs().some((p) => p.number === pr.number && same(p.owner, pr.owner) && same(p.repo, pr.repo))
    if (isNew && budget.newPRs >= MAX_NEW_PRS_PER_PASS) {
      if (budget.newPRs === MAX_NEW_PRS_PER_PASS) {
        logger.warn("capture: new PR limit reached for this pass", { limit: MAX_NEW_PRS_PER_PASS })
        budget.newPRs++
      }
      return false
    }
    if (extra.directory && tools) {
      const ok = await matchesRepo(extra.directory, pr.owner, pr.repo)
      if (lookups.signal.aborted) return false
      if (!ok) {
        const badDir = extra.directory
        extra = { ...extra, directory: undefined }
        sessions = sessions.map((s) => {
          if (s.cwd !== badDir) return s
          const { cwd: _, ...rest } = s
          return rest
        })
      }
    }
    const { id, changed, created } = register(pr, event.agent, event.at, sessions, extra)
    if (created) budget.newPRs++
    done()
    if (changed) {
      logger.info("capture: pull request recorded", { prId: id, agent: event.agent })
      events.emit("capture.received", { prId: id, title: null, agent: event.agent })
    }
    return changed
  }

  const pass = async () => {
    ensureDirs()
    if (!lock()) return
    let changed = false
    const budget = { newPRs: 0, ghLookups: 0 }
    try {
      prune()
      let processed = 0
      for (const name of pending()) {
        if (processed >= MAX_PER_PASS || stopped) break
        if ((retries.get(name)?.next ?? 0) > clock.now()) continue
        processed++
        // Requests are answered between events, however many there are.
        await new Promise((resolve) => setImmediate(resolve))
        if (stopped) break
        const file = path.join(dir, name)
        try {
          utimesSync(lockFile, new Date(), new Date())
          const text = readEvent(file)
          let raw: unknown
          try {
            raw = JSON.parse(text)
          } catch {
            throw new BadEvent("not valid JSON")
          }
          changed = (await handle(name, normalizeEvent(raw, clock.now()), budget)) || changed
        } catch (err) {
          if (code(err) === "ENOENT" && !existsSync(file)) continue
          if (err instanceof BadEvent) reject(name, err.message)
          else {
            // The store (or the disk) failed: keep the event and try again later.
            retries.set(name, { attempts: retries.get(name)?.attempts ?? 0, next: clock.now() + RETRY_DELAYS_MS[0]! })
            logger.error("capture: could not record event, will retry", { file: name, error: err instanceof Error ? err.name : "unknown" })
          }
        }
      }
    } finally {
      rmSync(lockFile, { force: true })
      if (changed) events.emit("prs.changed", {})
    }
  }

  const drain = () => {
    chain = chain
      .then(pass)
      .catch((err) => logger.error("capture: inbox scan failed", { error: err instanceof Error ? err.message : String(err) }))
    return chain
  }

  const soon = () => {
    if (debounce || stopped) return
    debounce = setTimeout(() => {
      debounce = undefined
      void drain()
    }, 100)
  }

  return {
    dir,
    failedDir,
    drain,
    acknowledged: (nonce) => existsSync(path.join(dir, `.test-ack-${nonce}`)),
    async start() {
      stopped = false
      lookups = new AbortController()
      try {
        ensureDirs()
        // Our own lock and acknowledgement files must not wake us.
        watcher = watch(dir, (_event, file) => {
          if (!file || !String(file).startsWith(".")) soon()
        })
        watcher.on("error", () => watcher?.close())
      } catch (err) {
        logger.warn("capture: cannot watch the inbox, scanning only", { error: err instanceof Error ? err.message : String(err) })
      }
      interval = setInterval(() => void drain(), deps.scanIntervalMs ?? 30_000)
      interval.unref?.()
      await drain()
    },
    async stop() {
      stopped = true
      lookups.abort()
      watcher?.close()
      if (interval) clearInterval(interval)
      if (debounce) clearTimeout(debounce)
      debounce = undefined
      await chain
    },
  }
}
