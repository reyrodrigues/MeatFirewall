import type { Database } from "bun:sqlite"
import { realpathSync } from "node:fs"
import {
  importReport,
  AppError,
  brief as briefSchema,
  chatMessage,
  connection,
  fileState,
  fileTouch,
  lineComment,
  modelInfo,
  prRecord,
  sessionRef,
  settings as settingsSchema,
  verdict as verdictSchema,
  chunkProgress,
  type AgentKind,
  type Brief,
  type ChatMessage,
  type Connection,
  type FileState,
  type FileTouch,
  type LineComment,
  type ModelInfo,
  type PRRecord,
  type SessionRef,
  type Settings,
} from "@meatfirewall/shared"
import { checkBaseUrl as checkCatalogueBaseUrl } from "@meatfirewall/shared/catalogue"
import { z } from "zod"
import type { DataStore, Logger, PublishLog, RemoteContextRow, Store } from "../ports.ts"
import { redact } from "../tools/redact.ts"
import { mapDbError, openDatabase, type OpenDbOptions } from "./db.ts"

/** A stored row that failed validation and was left out of a read. Never carries its content. */
export interface BadRow {
  table: string
  key: string
}

/** Used by the legacy import to stay repeatable. */
export interface ImportLedger {
  importSeen(key: string): boolean
  importMark(key: string): void
}

export interface SqliteStore extends Store, ImportLedger, DataStore, PublishLog {
  getConnection(id: string): Connection | undefined
  badRows(): BadRow[]
}

export interface OpenStoreOptions extends OpenDbOptions {
  logger?: Logger
}

const remoteRow = z.object({ url: z.string(), author: z.string(), updatedAt: z.string() })
const touchList = z.array(fileTouch)
const peerRow = z.object({
  /** Left out for GitHub. */
  host: z.string().optional(),
  owner: z.string(),
  repo: z.string(),
  comments: z.array(
    z.object({ author: z.string(), body: z.string(), path: z.string(), hunk: z.string(), url: z.string(), createdAt: z.number() }),
  ),
})
const repoId = (owner: string, repo: string, host = "github.com") =>
  `${host === "github.com" ? "" : `${host}/`}${owner}/${repo}`.toLowerCase()

/** Database files this process currently has open: their streaming messages are still live. */
const openFiles = new Map<string, number>()

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

function json(text: unknown): unknown {
  if (typeof text !== "string") return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Validate before writing: bad data never gets in, and unknown fields are dropped. */
function check<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value)
  if (r.success) return r.data
  throw new AppError("invalid_input", `Invalid ${what}`, { fields: r.error.issues.map((i) => i.path.join(".")) })
}

function toJson(value: unknown, what: string): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw new AppError("invalid_input", `Invalid ${what}`)
  return text
}

/** A connection's address must be valid and must not carry credentials or query params. */
function checkBaseUrl(raw: string): void {
  const checked = checkCatalogueBaseUrl(raw)
  if (!checked.ok) throw new AppError("invalid_input", checked.reason)
}

export function openStore(opts: OpenStoreOptions): SqliteStore {
  const { db, file } = openDatabase(opts)
  const path = realpathSync(file)
  try {
    if (!openFiles.get(path)) stopStaleMessages(db)
    else stopStaleMessages(db, process.pid)
  } catch (err) {
    db.close()
    throw mapDbError(err)
  }
  openFiles.set(path, (openFiles.get(path) ?? 0) + 1)
  return createStore(
    db,
    opts.logger,
    () => opts.clock.now(),
    () => {
      const n = (openFiles.get(path) ?? 1) - 1
      if (n > 0) openFiles.set(path, n)
      else openFiles.delete(path)
    },
  )
}

/** Answers whose process is gone will never finish. `keep` is a pid that is known to be answering. */
function stopStaleMessages(db: Database, keep?: number): void {
  db.transaction(() => {
    const rows = db.query("SELECT id, writer_pid FROM chat_messages WHERE status IN ('queued','streaming')").all() as {
      id: string
      writer_pid: number | null
    }[]
    const stop = db.query(
      "UPDATE chat_messages SET status = 'stopped', writer_pid = NULL, data = CASE WHEN json_valid(data) THEN json_set(data, '$.status', 'stopped') ELSE data END WHERE id = ?",
    )
    for (const r of rows) {
      const pid = r.writer_pid
      const live = pid !== null && (pid === process.pid ? pid === keep : alive(pid))
      if (!live) stop.run(r.id)
    }
  }).immediate()
}

function createStore(db: Database, logger: Logger | undefined, clockNow: () => number, onClose: () => void): SqliteStore {
  const bad = new Map<string, BadRow>()
  const remoteVersion = new Map<string, number>()
  let settingsCache: { version: number; value: Settings } | undefined
  let closed = false

  const bumpRemoteVersion = (prId: string) => void remoteVersion.set(prId, (remoteVersion.get(prId) ?? 0) + 1)
  const dataVersion = () => (db.query("PRAGMA data_version").get() as { data_version: number }).data_version

  const report = (table: string, key: string): undefined => {
    const id = `${table}\u0000${key}`
    if (!bad.has(id)) {
      bad.set(id, { table, key })
      logger?.warn("Skipped an unreadable row", { table, key })
    }
    return undefined
  }

  function read<S extends z.ZodType>(schema: S, value: unknown, table: string, key: string): z.output<S> | undefined {
    const r = schema.safeParse(value)
    return r.success ? r.data : report(table, key)
  }

  function guard<T>(fn: () => T): T {
    try {
      return fn()
    } catch (err) {
      throw mapDbError(err)
    }
  }
  /** One consistent snapshot for reads that take several queries. */
  const snapshot = <T>(fn: () => T): T => guard(() => db.transaction(fn).deferred())
  /** BEGIN IMMEDIATE: nothing can write between our read and our write. */
  const write = <T>(fn: () => T): T => guard(() => db.transaction(fn).immediate())

  const all = <T>(sql: string, ...params: (string | number | null)[]) => db.query(sql).all(...params) as T[]
  const one = <T>(sql: string, ...params: (string | number | null)[]) => (db.query(sql).get(...params) ?? undefined) as T | undefined
  const run = (sql: string, ...params: (string | number | null)[]) => void db.query(sql).run(...params)

  // ---------------------------------------------------------------- PRs

  function sessionsOf(prId: string): SessionRef[] {
    const rows = all<{ agent: string; session_id: string; data: string }>(
      "SELECT agent, session_id, data FROM pr_sessions WHERE pr_id = ? ORDER BY position, rowid",
      prId,
    )
    return rows.flatMap((r) => read(sessionRef, json(r.data), "pr_sessions", `${prId}/${r.agent}/${r.session_id}`) ?? [])
  }

  function readPR(row: { id: string; data: string }, sessions?: SessionRef[]): PRRecord | undefined {
    const data = json(row.data) as Record<string, unknown> | undefined
    if (!data || data.id !== row.id) return report("prs", row.id)
    return read(prRecord, { ...data, sessions: sessions ?? sessionsOf(row.id) }, "prs", row.id)
  }

  const getPRRow = (id: string) => one<{ id: string; data: string }>("SELECT id, data FROM prs WHERE id = ?", id)

  function writePR(input: PRRecord): PRRecord {
    const checked = check(prRecord, input, "pull request")
    const { sessions, ...rest } = checked
    // An upsert, never REPLACE: replacing the row would cascade-delete everything under it.
    run(
      "INSERT INTO prs (id, data, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at",
      rest.id,
      JSON.stringify(rest),
      rest.createdAt,
    )
    const next = new Map(sessions.map((s) => [`${s.agent}\u0000${s.sessionId}`, s]))
    for (const row of all<{ agent: string; session_id: string; data: string }>(
      "SELECT agent, session_id, data FROM pr_sessions WHERE pr_id = ?",
      rest.id,
    )) {
      if (next.has(`${row.agent}\u0000${row.session_id}`)) continue
      // An unreadable row was never shown to the caller, so leaving it out is not a removal.
      if (sessionRef.safeParse(json(row.data)).success)
        run("DELETE FROM pr_sessions WHERE pr_id = ? AND agent = ? AND session_id = ?", rest.id, row.agent, row.session_id)
    }
    let position = 0
    for (const s of next.values()) {
      run(
        "INSERT INTO pr_sessions (pr_id, agent, session_id, data, position) VALUES (?, ?, ?, ?, ?) ON CONFLICT (pr_id, agent, session_id) DO UPDATE SET data = excluded.data, position = excluded.position",
        rest.id,
        s.agent,
        s.sessionId,
        JSON.stringify(s),
        position++,
      )
    }
    return checked
  }

  // ---------------------------------------------------------------- file states

  type StateRow = { path: string; reviewed: number; reviewed_hash: string | null; verdict: string | null; progress: string | null }

  function readState(prId: string, r: StateRow): FileState {
    const key = `${prId}/${r.path}`
    // A bad column loses that column only.
    const v = r.verdict === null ? undefined : read(verdictSchema, json(r.verdict), "file_state.verdict", key)
    const p = r.progress === null ? undefined : read(chunkProgress, json(r.progress), "file_state.progress", key)
    return {
      path: r.path,
      reviewed: r.reviewed === 1,
      ...(r.reviewed_hash === null ? {} : { reviewedHash: r.reviewed_hash }),
      ...(v ? { verdict: v } : {}),
      ...(p ? { progress: p } : {}),
    }
  }

  // ---------------------------------------------------------------- briefs, messages, settings

  function readBrief(prId: string, r: { path: string; chunk_key: string; data: string }): Brief | undefined {
    return read(briefSchema, json(r.data), "briefs", `${prId}/${r.path}/${r.chunk_key}`)
  }

  function readSettings(): Settings {
    const input: Record<string, unknown> = {}
    for (const r of all<{ key: string; value: string }>("SELECT key, value FROM settings")) {
      if (!Object.hasOwn(settingsSchema.shape, r.key)) continue
      const field = settingsSchema.shape[r.key as keyof Settings]
      const value = json(r.value)
      if (value !== undefined && field.safeParse(value).success) input[r.key] = value
      else report("settings", r.key)
    }
    return settingsSchema.parse(input)
  }

  return {
    badRows: () => [...bad.values()],

    listPRs: () =>
      snapshot(() => {
        const prRows = all<{ id: string; data: string }>("SELECT id, data FROM prs ORDER BY created_at DESC, id")
        if (prRows.length === 0) return []
        const byPr = new Map<string, SessionRef[]>()
        for (const r of all<{ pr_id: string; agent: string; session_id: string; data: string }>(
          "SELECT pr_id, agent, session_id, data FROM pr_sessions ORDER BY pr_id, position, rowid",
        )) {
          const parsed = read(sessionRef, json(r.data), "pr_sessions", `${r.pr_id}/${r.agent}/${r.session_id}`)
          if (!parsed) continue
          const list = byPr.get(r.pr_id)
          if (list) list.push(parsed)
          else byPr.set(r.pr_id, [parsed])
        }
        return prRows.flatMap((r) => readPR(r, byPr.get(r.id) ?? []) ?? [])
      }),

    getPR: (id) =>
      snapshot(() => {
        const row = getPRRow(id)
        return row ? readPR(row) : undefined
      }),

    putPR: (pr) => void write(() => writePR(pr)),

    updatePR: (id, fn) =>
      write(() => {
        const row = getPRRow(id)
        const current = row ? readPR(row) : undefined
        if (!current) return undefined
        const next = fn(current)
        if (next.id !== id) throw new AppError("invalid_input", "A pull request's id cannot change.")
        return writePR(next)
      }),

    deletePR: (id) =>
      write(() => {
        run("DELETE FROM gh_cache WHERE pr_id = ?", id)
        run("DELETE FROM prs WHERE id = ?", id) // everything else cascades
        bumpRemoteVersion(id)
      }),

    recordSession: (ref) =>
      guard(() => {
        const s = check(sessionRef, ref, "session")
        run(
          `INSERT INTO session_index (agent, session_id, cwd, recorded_at, data) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (agent, session_id) DO UPDATE SET cwd = excluded.cwd, recorded_at = excluded.recorded_at, data = excluded.data
           WHERE excluded.recorded_at >= session_index.recorded_at`,
          s.agent,
          s.sessionId,
          s.cwd ?? null,
          s.recordedAt,
          JSON.stringify(s),
        )
      }),

    listSessions: ({ since, cwd }) =>
      guard(() =>
        all<{ agent: string; session_id: string; data: string }>(
          "SELECT agent, session_id, data FROM session_index WHERE recorded_at >= ?1 AND (?2 IS NULL OR cwd = ?2) ORDER BY recorded_at DESC",
          since,
          cwd ?? null,
        ).flatMap((r) => read(sessionRef, json(r.data), "session_index", `${r.agent}/${r.session_id}`) ?? []),
      ),

    latestSessionByAgent: (agent: AgentKind) =>
      guard(() => {
        const row = one<{ at: number | null }>(
          "SELECT MAX(recorded_at) AS at FROM session_index WHERE agent = ? AND json_valid(data) AND coalesce(json_extract(data, '$.discovered'), 0) = 0",
          agent,
        )
        return row?.at ?? null
      }),

    listFileStates: (prId) =>
      guard(() =>
        all<StateRow>("SELECT path, reviewed, reviewed_hash, verdict, progress FROM file_state WHERE pr_id = ? ORDER BY path", prId).map(
          (r) => readState(prId, r),
        ),
      ),

    updateFileState: (prId, path, fn) =>
      write(() => {
        const row = one<StateRow>(
          "SELECT path, reviewed, reviewed_hash, verdict, progress FROM file_state WHERE pr_id = ? AND path = ?",
          prId,
          path,
        )
        const next = check(fileState, { ...fn(row ? readState(prId, row) : { path, reviewed: false }), path }, "file state")
        run(
          `INSERT INTO file_state (pr_id, path, reviewed, reviewed_hash, verdict, progress) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (pr_id, path) DO UPDATE SET reviewed = excluded.reviewed, reviewed_hash = excluded.reviewed_hash, verdict = excluded.verdict, progress = excluded.progress`,
          prId,
          path,
          next.reviewed ? 1 : 0,
          next.reviewedHash ?? null,
          next.verdict ? JSON.stringify(next.verdict) : null,
          next.progress ? JSON.stringify(next.progress) : null,
        )
        return next
      }),

    getBrief: (prId, path, chunkKey = "") =>
      guard(() => {
        const row = one<{ path: string; chunk_key: string; data: string }>(
          "SELECT path, chunk_key, data FROM briefs WHERE pr_id = ? AND path = ? AND chunk_key = ?",
          prId,
          path,
          chunkKey,
        )
        return row ? readBrief(prId, row) : undefined
      }),

    listBriefs: (prId) =>
      guard(() =>
        all<{ path: string; chunk_key: string; data: string }>(
          "SELECT path, chunk_key, data FROM briefs WHERE pr_id = ? AND chunk_key = '' ORDER BY path",
          prId,
        ).flatMap((r) => readBrief(prId, r) ?? []),
      ),

    putBrief: (prId, input, chunkKey = "") =>
      guard(() => {
        const b = check(briefSchema, input, "brief")
        run(
          `INSERT INTO briefs (pr_id, path, chunk_key, data, diff_hash, model, origin) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (pr_id, path, chunk_key) DO UPDATE SET data = excluded.data, diff_hash = excluded.diff_hash, model = excluded.model, origin = excluded.origin`,
          prId,
          b.path,
          chunkKey,
          JSON.stringify(b),
          b.diffHash,
          b.model ?? null,
          b.origin,
        )
      }),

    deleteBriefsExcept: (prId, paths) =>
      guard(() => run("DELETE FROM briefs WHERE pr_id = ? AND path NOT IN (SELECT value FROM json_each(?))", prId, JSON.stringify(paths))),

    getRemoteContext: (prId) =>
      guard((): RemoteContextRow | undefined => {
        const r = one<{ url: string; author: string; updated_at: string; context: string }>(
          "SELECT url, author, updated_at, context FROM remote_contexts WHERE pr_id = ?",
          prId,
        )
        if (!r) return undefined
        const head = read(remoteRow, { url: r.url, author: r.author, updatedAt: r.updated_at }, "remote_contexts", prId)
        const context = json(r.context)
        if (context === undefined) return report("remote_contexts", prId)
        return head ? { ...head, context } : undefined
      }),

    putRemoteContext: (prId, row) =>
      guard(() => {
        if (row === null) {
          run("DELETE FROM remote_contexts WHERE pr_id = ?", prId)
          bumpRemoteVersion(prId)
          return
        }
        const head = check(remoteRow, row, "imported context")
        run(
          `INSERT INTO remote_contexts (pr_id, url, author, updated_at, context) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (pr_id) DO UPDATE SET url = excluded.url, author = excluded.author, updated_at = excluded.updated_at, context = excluded.context`,
          prId,
          head.url,
          head.author,
          head.updatedAt,
          toJson(row.context, "imported context"),
        )
        bumpRemoteVersion(prId)
      }),

    remoteContextVersion: (prId) => guard(() => dataVersion() * 0x100000 + (remoteVersion.get(prId) ?? 0)),

    listMessages: (prId, path) =>
      guard(() =>
        all<{ id: string; data: string }>(
          "SELECT id, data FROM chat_messages WHERE pr_id = ?1 AND (?2 IS NULL OR path = ?2) ORDER BY created_at, rowid",
          prId,
          path ?? null,
        ).flatMap((r) => read(chatMessage, json(r.data), "chat_messages", r.id) ?? ([] as ChatMessage[])),
      ),

    listOtherUserMessages: (prId, excludePath) =>
      guard(() =>
        all<{ id: string; data: string }>(
          "SELECT id, data FROM chat_messages WHERE pr_id = ? AND path <> ? AND status = 'done' AND json_valid(data) AND json_extract(data, '$.role') = 'user' ORDER BY created_at, rowid",
          prId,
          excludePath,
        ).flatMap((r) => read(chatMessage, json(r.data), "chat_messages", r.id) ?? ([] as ChatMessage[])),
      ),

    listLineComments: (prId) =>
      guard(() =>
        all<{ id: string; data: string }>("SELECT id, data FROM line_comments WHERE pr_id = ? ORDER BY created_at, rowid", prId).flatMap(
          (r) => read(lineComment, json(r.data), "line_comments", r.id) ?? ([] as LineComment[]),
        ),
      ),
    putLineComment: (input) =>
      guard(() => {
        const c = check(lineComment, input, "comment")
        run(
          "INSERT INTO line_comments (id, pr_id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
          c.id,
          c.prId,
          c.createdAt,
          JSON.stringify(c),
        )
      }),
    deleteLineComment: (prId, id) => guard(() => run("DELETE FROM line_comments WHERE pr_id = ? AND id = ?", prId, id)),

    putMessage: (input) =>
      guard(() => {
        const m = check(chatMessage, input, "message")
        const pending = m.status === "queued" || m.status === "streaming"
        run(
          `INSERT INTO chat_messages (id, pr_id, path, status, created_at, data, writer_pid) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET pr_id = excluded.pr_id, path = excluded.path, status = excluded.status,
             created_at = excluded.created_at, data = excluded.data, writer_pid = excluded.writer_pid`,
          m.id,
          m.prId,
          m.path,
          m.status,
          m.createdAt,
          JSON.stringify(m),
          pending ? process.pid : null,
        )
      }),

    getCache: <T>(prId: string, kind: string) =>
      guard(() => {
        const r = one<{ at: number; data: string }>("SELECT at, data FROM gh_cache WHERE pr_id = ? AND kind = ?", prId, kind)
        if (!r) return undefined
        const data = json(r.data)
        // The shape depends on `kind`, so the caller must validate it.
        return data === undefined ? report("gh_cache", `${prId}/${kind}`) : { at: r.at, data: data as T }
      }),

    putCache: (prId, kind, data) =>
      guard(() =>
        run(
          "INSERT INTO gh_cache (pr_id, kind, at, data) VALUES (?, ?, ?, ?) ON CONFLICT (pr_id, kind) DO UPDATE SET at = excluded.at, data = excluded.data",
          prId,
          kind,
          clockNow(),
          toJson(data, "cache entry"),
        ),
      ),

    getTouches: (ref) =>
      guard(() => {
        const r = one<{ sig: string; data: string }>(
          "SELECT sig, data FROM touch_cache WHERE agent = ? AND session_id = ?",
          ref.agent,
          ref.sessionId,
        )
        if (!r) return undefined
        const touches: FileTouch[] | undefined = read(touchList, json(r.data), "touch_cache", `${ref.agent}/${ref.sessionId}`)
        return touches ? { sig: r.sig, touches } : undefined
      }),

    putTouches: (ref, value) =>
      guard(() =>
        run(
          "INSERT INTO touch_cache (agent, session_id, sig, data) VALUES (?, ?, ?, ?) ON CONFLICT (agent, session_id) DO UPDATE SET sig = excluded.sig, data = excluded.data",
          ref.agent,
          ref.sessionId,
          check(z.string(), value.sig, "signature"),
          JSON.stringify(check(touchList, value.touches, "file touches")),
        ),
      ),

    listConnections: () =>
      guard(() =>
        all<{ id: string; data: string }>("SELECT id, data FROM connections ORDER BY rowid").flatMap(
          (r) => read(connection, json(r.data), "connections", r.id) ?? ([] as Connection[]),
        ),
      ),

    getConnection: (id) =>
      guard(() => {
        const r = one<{ id: string; data: string }>("SELECT id, data FROM connections WHERE id = ?", id)
        return r ? read(connection, json(r.data), "connections", r.id) : undefined
      }),

    putConnection: (input) =>
      guard(() => {
        const c = check(connection, input, "connection") // drops unknown fields, so no key can ride along
        if (c.kind !== "cli") checkBaseUrl(c.baseUrl)
        if (c.lastTest?.message) c.lastTest.message = redact(c.lastTest.message)
        run("INSERT INTO connections (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data", c.id, JSON.stringify(c))
      }),

    deleteConnection: (id) =>
      write(() => {
        run("DELETE FROM models WHERE connection_id = ?", id)
        run("DELETE FROM connections WHERE id = ?", id)
      }),

    getModels: (connectionId) =>
      guard(() => {
        const r = one<{ at: number; data: string }>("SELECT at, data FROM models WHERE connection_id = ?", connectionId)
        if (!r) return undefined
        const list = json(r.data)
        if (!Array.isArray(list)) return report("models", connectionId)
        const models: ModelInfo[] = list.flatMap((m, i) => read(modelInfo, m, "models", `${connectionId}/${i}`) ?? [])
        return { at: r.at, models }
      }),

    putModels: (connectionId, models) =>
      guard(() =>
        run(
          "INSERT INTO models (connection_id, at, data) VALUES (?, ?, ?) ON CONFLICT (connection_id) DO UPDATE SET at = excluded.at, data = excluded.data",
          connectionId,
          clockNow(),
          JSON.stringify(check(z.array(modelInfo), models, "model list")),
        ),
      ),

    getSettings: () =>
      guard(() => {
        const version = dataVersion()
        if (settingsCache && settingsCache.version === version) return settingsCache.value
        const value = readSettings()
        settingsCache = { version, value }
        return value
      }),

    updateSettings: (patch) =>
      write(() => {
        const keys = Object.entries(patch)
          .filter(([k, v]) => v !== undefined && Object.hasOwn(settingsSchema.shape, k))
          .map(([k]) => k as keyof Settings)
        const next = check(settingsSchema, { ...readSettings(), ...Object.fromEntries(keys.map((k) => [k, patch[k]])) }, "setting")
        for (const k of keys)
          run(
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            k,
            JSON.stringify(next[k]),
          )
        settingsCache = { version: dataVersion(), value: next }
        return next
      }),

    importSeen: (key) => guard(() => one("SELECT 1 FROM legacy_imports WHERE key = ?", key) !== undefined),
    importMark: (key) => guard(() => run("INSERT OR IGNORE INTO legacy_imports (key) VALUES (?)", key)),

    // Among GitHub's caches, but not caches: what was published ("publish:"), and the context a model was paid to write.
    cacheBytes: () =>
      guard(() => {
        const size = (table: string, where = "") =>
          one<{ n: number }>(`SELECT coalesce(sum(length(CAST(data AS BLOB))), 0) AS n FROM ${table} ${where}`)!.n
        return size("gh_cache", "WHERE kind NOT LIKE 'publish:%' AND kind <> 'written-context'") + size("touch_cache") + size("models")
      }),
    clearCaches: () =>
      write(() => {
        run("DELETE FROM gh_cache WHERE kind NOT LIKE 'publish:%' AND kind <> 'written-context'")
        run("DELETE FROM touch_cache")
        run("DELETE FROM models")
      }),
    listPeerRepos: () =>
      guard(() =>
        all<{ repo: string; at: number; data: string }>("SELECT repo, at, data FROM peer_comments ORDER BY repo").flatMap((r) => {
          const row = read(peerRow, json(r.data), "peer_comments", r.repo)
          return row ? [{ ...row, at: r.at }] : []
        }),
      ),
    getPeerComments: (owner, repo, host) =>
      guard(() => {
        const r = one<{ data: string }>("SELECT data FROM peer_comments WHERE repo = ?", repoId(owner, repo, host))
        return (r && read(peerRow, json(r.data), "peer_comments", repoId(owner, repo, host))?.comments) ?? []
      }),
    putPeerComments: (owner, repo, comments, host = "github.com") =>
      write(() => {
        const id = repoId(owner, repo, host)
        if (comments) {
          const row = check(peerRow, { owner, repo, ...(host === "github.com" ? {} : { host }), comments }, "comments")
          run(
            "INSERT INTO peer_comments (repo, at, data) VALUES (?, ?, ?) ON CONFLICT (repo) DO UPDATE SET at = excluded.at, data = excluded.data",
            id,
            clockNow(),
            JSON.stringify(row),
          )
          return
        }
        run("DELETE FROM peer_comments WHERE repo = ?", id)
        run(
          `UPDATE briefs SET data = json_remove(data, '$.remarks') WHERE json_valid(data)
             AND pr_id IN (SELECT id FROM prs WHERE json_valid(data) AND lower(json_extract(data, '$.owner') || '/' || json_extract(data, '$.repo')) = ?
               AND lower(json_extract(data, '$.url')) LIKE ?)`,
          repoId(owner, repo),
          `https://${host.toLowerCase()}/%`,
        )
      }),
    saveImport: (report) =>
      guard(() =>
        run(
          "INSERT INTO meta (key, value) VALUES ('lastImport', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          JSON.stringify({ at: clockNow(), ...report }),
        ),
      ),
    lastImport: () =>
      guard(() => {
        const row = one<{ value: string }>("SELECT value FROM meta WHERE key = 'lastImport'")
        return row ? read(importReport, json(row.value), "meta.value", "lastImport") : undefined
      }),

    getPublishState: (prUrl, key) =>
      guard(() => one<{ value: string }>("SELECT value FROM publish_log WHERE pr_url = ? AND key = ?", prUrl.toLowerCase(), key)?.value),
    setPublishState: (prUrl, key, value) =>
      guard(() => {
        if (value === undefined) run("DELETE FROM publish_log WHERE pr_url = ? AND key = ?", prUrl.toLowerCase(), key)
        else
          run(
            "INSERT INTO publish_log (pr_url, key, value) VALUES (?, ?, ?) ON CONFLICT (pr_url, key) DO UPDATE SET value = excluded.value",
            prUrl.toLowerCase(),
            key,
            value,
          )
      }),

    close: () => {
      if (closed) return
      closed = true
      guard(() => db.close())
      onClose()
    },
  }
}
