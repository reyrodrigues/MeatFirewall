import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { AppError, defaultSettings, type Connection, type SessionRef } from "@meatfirewall/shared"
import { MIGRATIONS, type Migration } from "../../src/store/index.ts"
import { brief, cleanup, message, open, pr, tempHome } from "./helpers.ts"

cleanup()

const session = (sessionId: string, recordedAt = 10, cwd = "/w"): SessionRef => ({ agent: "claude-code", sessionId, recordedAt, cwd })
const raw = (home: string, sql: string, ...params: (string | number)[]) => {
  const db = new Database(path.join(home, "app.db"))
  try {
    return db.query(sql).all(...params) as Record<string, unknown>[]
  } finally {
    db.close()
  }
}
const mode = (p: string) => statSync(p).mode & 0o777
const appError = (fn: () => unknown): AppError => {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    return err as AppError
  }
  throw new Error("expected an AppError")
}

test("line comments: kept in order, reworded in place, gone with their PR", () => {
  const home = tempHome()
  const store = open(home)
  const p = pr()
  store.putPR(p)
  const c = (id: string, createdAt: number) => ({
    id,
    prId: p.id,
    path: "a.ts",
    side: "new" as const,
    line: 2,
    quote: "x",
    body: id,
    createdAt,
    updatedAt: createdAt,
  })
  store.putLineComment(c("b", 2))
  store.putLineComment(c("a", 1))
  store.putLineComment({ ...c("b", 2), body: "again" })
  expect(store.listLineComments(p.id).map((x) => x.body)).toEqual(["a", "again"])
  store.deleteLineComment(p.id, "a")
  store.deletePR(p.id)
  store.putPR(p)
  expect(store.listLineComments(p.id)).toEqual([])
  store.close()
})

describe("opening", () => {
  test("private folder and files, WAL, foreign keys, schema version", () => {
    const home = tempHome()
    const store = open(home)
    store.putPR(pr())
    expect(mode(home)).toBe(0o700)
    for (const f of readdirSync(home)) expect(mode(path.join(home, f))).toBe(0o600)
    expect(readdirSync(home)).toContain("app.db-wal")
    store.close()
    store.close()
    expect(raw(home, "PRAGMA journal_mode")[0]).toEqual({ journal_mode: "wal" })
    expect(raw(home, "PRAGMA user_version")[0]).toEqual({ user_version: MIGRATIONS.at(-1)!.version })
  })

  test("tightens loose permissions", () => {
    const home = tempHome()
    open(home).close()
    chmodSync(home, 0o755)
    chmodSync(path.join(home, "app.db"), 0o644)
    open(home).close()
    expect(mode(home)).toBe(0o700)
    expect(mode(path.join(home, "app.db"))).toBe(0o600)
  })

  test("refuses a newer database and leaves it alone", () => {
    const home = tempHome()
    open(home).close()
    raw(home, "PRAGMA user_version = 99")
    const before = readFileSync(path.join(home, "app.db"))
    const err = appError(() => open(home))
    expect(err.code).toBe("conflict")
    expect(err.message).toContain("newer version")
    expect(readFileSync(path.join(home, "app.db")).equals(before)).toBe(true)
  })

  test("a damaged file is an AppError", () => {
    const home = tempHome()
    open(home).close()
    for (const f of readdirSync(home)) rmSync(path.join(home, f))
    writeFileSync(path.join(home, "app.db"), "this is not a database".repeat(100))
    expect(appError(() => open(home)).code).toBe("conflict")
  })

  const latest = MIGRATIONS.at(-1)!.version
  const extra: Migration = { version: latest + 1, up: (db) => void db.exec("CREATE TABLE extra (x)") }

  test("backs up an existing database before migrating, but not a new one", () => {
    const home = tempHome()
    const store = open(home)
    store.putPR(pr())
    store.close()
    expect(readdirSync(home).filter((f) => f.endsWith(".bak"))).toEqual([])
    open(home, { migrations: [...MIGRATIONS, extra] }).close()
    const backups = readdirSync(home).filter((f) => f.endsWith(".bak"))
    expect(backups).toHaveLength(1)
    const backup = path.join(home, backups[0]!)
    expect(mode(backup)).toBe(0o600)
    const db = new Database(backup)
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: latest })
    expect(db.query("SELECT id FROM prs").all()).toEqual([{ id: "o-r-1" }])
    db.close()
    expect(raw(home, "PRAGMA user_version")[0]).toEqual({ user_version: latest + 1 })
  })

  test("a failing migration leaves the old schema and data", () => {
    const home = tempHome()
    const store = open(home)
    store.putPR(pr())
    store.close()
    const broken: Migration = {
      version: latest + 2,
      up: () => {
        throw new Error("boom")
      },
    }
    expect(appError(() => open(home, { migrations: [...MIGRATIONS, extra, broken] })).message).toContain("boom")
    expect(raw(home, "PRAGMA user_version")[0]).toEqual({ user_version: latest })
    expect(raw(home, "SELECT name FROM sqlite_master WHERE name = 'extra'")).toEqual([])
    const again = open(home)
    expect(again.getPR("o-r-1")).toBeDefined()
    again.close()
    expect(existsSync(path.join(home, "app.db"))).toBe(true)
  })
})

describe("pull requests", () => {
  test("round trip, ordering, update and session changes", () => {
    const store = open(tempHome())
    const a = pr("o-r-1", { sessions: [session("s2"), session("s1")], reviewModel: { connectionId: "c", modelId: "m" } })
    store.putPR(a)
    store.putPR(pr("o-r-2", { createdAt: 2 }))
    expect(store.getPR("o-r-1")).toEqual(a)
    expect(store.listPRs().map((p) => p.id)).toEqual(["o-r-2", "o-r-1"])
    const next = store.updatePR("o-r-1", (p) => ({ ...p, branch: "b", sessions: [session("s3"), p.sessions[1]!] }))
    expect(next?.sessions.map((s) => s.sessionId)).toEqual(["s3", "s1"])
    expect(store.getPR("o-r-1")).toEqual(next)
    expect(store.updatePR("nope", (p) => p)).toBeUndefined()
    expect(appError(() => store.updatePR("o-r-1", (p) => ({ ...p, id: "other" }))).code).toBe("invalid_input")
    expect(() =>
      store.updatePR("o-r-1", () => {
        throw new TypeError("mine")
      }),
    ).toThrow(TypeError)
    expect(appError(() => store.putPR({ ...a, number: 1.5 })).code).toBe("invalid_input")
    store.close()
  })

  test("saving a PR again keeps everything under it", () => {
    const store = open(tempHome())
    store.putPR(pr())
    store.putBrief("o-r-1", brief("a.ts"))
    store.putPR(pr("o-r-1", { branch: "b" }))
    store.updatePR("o-r-1", (p) => p)
    expect(store.listBriefs("o-r-1")).toHaveLength(1)
    store.close()
  })

  test("delete cascades", () => {
    const home = tempHome()
    const store = open(home)
    for (const id of ["o-r-1", "o-r-2"]) {
      store.putPR(pr(id, { sessions: [session("s")] }))
      store.updateFileState(id, "a.ts", (s) => ({ ...s, reviewed: true }))
      store.putBrief(id, brief("a.ts"))
      store.putRemoteContext(id, { url: "u", author: "a", updatedAt: "t", context: {} })
      store.putMessage(message(`m-${id}`, { prId: id }))
      store.putCache(id, "details", {})
    }
    store.deletePR("o-r-1")
    store.close()
    for (const table of ["pr_sessions", "file_state", "briefs", "remote_contexts", "chat_messages", "gh_cache"]) {
      expect(raw(home, `SELECT DISTINCT pr_id FROM ${table}`)).toEqual([{ pr_id: "o-r-2" }])
    }
  })

  test("writes for an unknown PR are refused", () => {
    const store = open(tempHome())
    expect(appError(() => store.putBrief("x", brief("a.ts"))).code).toBe("not_found")
    expect(appError(() => store.putMessage(message("m"))).code).toBe("not_found")
    expect(appError(() => store.updateFileState("x", "a", (s) => s)).code).toBe("not_found")
    store.close()
  })
})

describe("records", () => {
  test("session index", () => {
    const store = open(tempHome())
    store.recordSession(session("a", 10))
    store.recordSession(session("b", 30, "/other"))
    store.recordSession(session("a", 20))
    store.recordSession(session("a", 5)) // older: ignored
    expect(store.listSessions({ since: 0 }).map((s) => s.recordedAt)).toEqual([30, 20])
    expect(store.listSessions({ since: 0, cwd: "/w" }).map((s) => s.sessionId)).toEqual(["a"])
    expect(store.listSessions({ since: 25 }).map((s) => s.sessionId)).toEqual(["b"])
    store.close()
  })

  test("file states, briefs, remote context, caches, touches, models", () => {
    const store = open(tempHome())
    store.putPR(pr())
    const state = store.updateFileState("o-r-1", "a.ts", (s) => ({
      ...s,
      verdict: { verdict: "approved", at: 1, diffHash: "h" },
      progress: { current: 0, reviewed: [], total: 2 },
    }))
    expect(store.listFileStates("o-r-1")).toEqual([state])

    store.putBrief("o-r-1", brief("a.ts"))
    store.putBrief("o-r-1", brief("a.ts", { chunkIndex: 1 }), "chunk1")
    store.putBrief("o-r-1", brief("gone.ts"))
    expect(store.listBriefs("o-r-1").map((b) => b.path)).toEqual(["a.ts", "gone.ts"])
    expect(store.getBrief("o-r-1", "a.ts", "chunk1")?.chunkIndex).toBe(1)
    store.deleteBriefsExcept("o-r-1", ["a.ts"])
    expect(store.listBriefs("o-r-1").map((b) => b.path)).toEqual(["a.ts"])
    expect(store.getBrief("o-r-1", "a.ts", "chunk1")).toBeDefined()

    const row = { url: "u", author: "a", updatedAt: "t", context: { files: { "a.ts": 1 } } }
    store.putRemoteContext("o-r-1", row)
    expect(store.getRemoteContext("o-r-1")).toEqual(row)
    store.putRemoteContext("o-r-1", null)
    expect(store.getRemoteContext("o-r-1")).toBeUndefined()

    store.putCache("o-r-1", "details", { a: 1 })
    expect(store.getCache<{ a: number }>("o-r-1", "details")).toEqual({ at: 5000, data: { a: 1 } })

    const ref = { agent: "opencode" as const, sessionId: "s" }
    store.putTouches(ref, { sig: "1", touches: [{ path: "a", op: "edit", tool: "Edit" }] })
    expect(store.getTouches(ref)?.sig).toBe("1")

    const model = {
      connectionId: "c",
      id: "m",
      name: "M",
      contextWindow: null,
      maxOutput: null,
      efforts: [],
      defaultEffort: null,
      tools: null,
    }
    store.putModels("c", [model])
    expect(store.getModels("c")).toEqual({ at: 5000, models: [model] })
    store.close()
  })

  test("settings", () => {
    const home = tempHome()
    let store = open(home)
    expect(store.getSettings()).toEqual(defaultSettings())
    const next = store.updateSettings({ onboarded: true, lowTouchPatterns: ["x"] })
    expect(next.onboarded).toBe(true)
    expect(appError(() => store.updateSettings({ chat: { maxTokens: 1 } })).code).toBe("invalid_input")
    store.close()
    store = open(home)
    expect(store.getSettings()).toEqual(next)
    store.close()
  })

  test("a setting that no longer exists is ignored, and the rest is kept", () => {
    const home = tempHome()
    let store = open(home)
    const saved = store.updateSettings({ onboarded: true })
    store.close()
    raw(home, `INSERT INTO settings (key, value) VALUES ('cloud', '{"enabled":true}')`)
    store = open(home)
    expect(store.getSettings()).toEqual(saved)
    expect(store.badRows()).toEqual([])
    store.close()
  })

  test("messages left running by an earlier run are stopped, live ones are not", () => {
    const home = tempHome()
    const first = open(home)
    first.putPR(pr())
    for (const status of ["queued", "streaming", "done", "error"] as const) first.putMessage(message(status, { status }))
    // A second store in the same process must not stop the first one's answers.
    const second = open(home)
    expect(second.listMessages("o-r-1").map((m) => m.status)).toEqual(["queued", "streaming", "done", "error"])
    second.close()
    first.close()
    const later = open(home)
    expect(later.listMessages("o-r-1", "a.ts").map((m) => m.status)).toEqual(["stopped", "stopped", "done", "error"])
    expect(later.listMessages("o-r-1", "a.ts")[1]?.text).toBe("partial")
    later.close()
  })
})

describe("bad rows", () => {
  test("one bad row never breaks a list, and is reported without its content", () => {
    const home = tempHome()
    const warnings: unknown[] = []
    const logger = { info() {}, error() {}, warn: (_: string, data?: unknown) => void warnings.push(data) }
    const store = open(home, { logger })
    store.putPR(pr("o-r-1", { sessions: [session("good"), session("bad")] }))
    store.putPR(pr("o-r-2"))
    store.putBrief("o-r-1", brief("a.ts"))
    store.putBrief("o-r-1", brief("b.ts"))
    store.putMessage(message("m1"))
    store.putMessage(message("m2"))
    store.updateFileState("o-r-1", "a.ts", (s) => ({ ...s, reviewed: true }))
    store.recordSession(session("good"))
    store.recordSession(session("bad"))
    store.updateSettings({ onboarded: true, lowTouchPatterns: ["x"] })
    raw(home, "UPDATE prs SET data = '{secret-content' WHERE id = 'o-r-2'")
    raw(home, "UPDATE pr_sessions SET data = '{}' WHERE session_id = 'bad'")
    raw(home, "UPDATE session_index SET data = 'nope' WHERE session_id = 'bad'")
    raw(home, "UPDATE briefs SET data = '{\"v\":1}' WHERE path = 'b.ts'")
    raw(home, "UPDATE chat_messages SET data = 'nope' WHERE id = 'm2'")
    raw(home, "UPDATE file_state SET verdict = 'nope' WHERE path = 'a.ts'")
    raw(home, "UPDATE settings SET value = '7' WHERE key = 'onboarded'")

    expect(store.listPRs().map((p) => p.id)).toEqual(["o-r-1"])
    expect(store.getPR("o-r-2")).toBeUndefined()
    expect(store.getPR("o-r-1")?.sessions.map((s) => s.sessionId)).toEqual(["good"])
    expect(store.listBriefs("o-r-1").map((b) => b.path)).toEqual(["a.ts"])
    expect(store.listMessages("o-r-1").map((m) => m.id)).toEqual(["m1"])
    expect(store.listSessions({ since: 0 })).toHaveLength(1)
    expect(store.listFileStates("o-r-1")).toEqual([{ path: "a.ts", reviewed: true }])
    expect(store.getSettings()).toMatchObject({ onboarded: false, lowTouchPatterns: ["x"] })
    expect(
      store
        .badRows()
        .map((r) => r.table)
        .sort(),
    ).toEqual(["briefs", "chat_messages", "file_state.verdict", "pr_sessions", "prs", "session_index", "settings"])
    expect(JSON.stringify(warnings)).not.toContain("secret-content")

    // Updating a PR does not throw away the session row nobody could read.
    store.updatePR("o-r-1", (p) => ({ ...p, branch: "b" }))
    store.close()
    expect(raw(home, "SELECT COUNT(*) AS n FROM pr_sessions")).toEqual([{ n: 2 }])
  })
})

describe("secrets", () => {
  test("a planted key never reaches any database file", () => {
    const home = tempHome()
    const key = "sk-plantedKEY0123456789abcdef"
    const store = open(home)
    const connection = {
      id: "c",
      name: "Host",
      kind: "anthropic",
      presetId: "custom",
      baseUrl: "https://api.example.com",
      hasKey: true,
      createdAt: 1,
      apiKey: key,
      headers: { authorization: `Bearer ${key}` },
      lastTest: { at: 1, ok: false, message: `Incorrect API key: ${key}`, secret: key },
    } as unknown as Connection
    store.putConnection(connection)
    for (const baseUrl of [`https://user:${key}@api.example.com`, `https://api.example.com/v1?api_key=${key}`]) {
      expect(appError(() => store.putConnection({ ...connection, id: "d", baseUrl })).message).not.toContain(key)
    }
    store.updateSettings({ apiKey: key, toolPaths: { gh: "/bin/gh", token: key } } as never)
    store.putModels("c", [
      {
        connectionId: "c",
        id: "m",
        name: "M",
        contextWindow: null,
        maxOutput: null,
        efforts: [],
        defaultEffort: null,
        tools: null,
        apiKey: key,
      } as never,
    ])
    store.putPR({ ...pr(), token: key, reviewModel: { connectionId: "c", modelId: "m", apiKey: key } } as never)
    expect(store.listConnections()).toHaveLength(1)
    expect(store.listConnections()[0]).not.toHaveProperty("apiKey")
    const scan = () => {
      for (const f of readdirSync(home)) expect(readFileSync(path.join(home, f)).includes(key)).toBe(false)
    }
    scan() // includes the write-ahead log
    store.close()
    scan()
  })

  test("deleting a connection removes its models", () => {
    const store = open(tempHome())
    store.putModels("c", [])
    store.deleteConnection("c")
    expect(store.getModels("c")).toBeUndefined()
    store.close()
  })

  test("SQL fast-paths: getConnection, listOtherUserMessages, latestSessionByAgent", () => {
    const store = open(tempHome())
    const c: Connection = {
      id: "c1",
      name: "Host",
      kind: "anthropic",
      presetId: "anthropic",
      baseUrl: "https://api.anthropic.com",
      hasKey: false,
      createdAt: 1,
    }
    store.putConnection(c)
    expect(store.getConnection("c1")).toEqual(c)
    expect(store.getConnection("missing")).toBeUndefined()

    store.putPR(pr("o-r-1"))
    store.putMessage({ ...message("u1"), path: "a.ts", role: "user", status: "done", createdAt: 1 })
    store.putMessage({ ...message("a1"), path: "a.ts", role: "assistant", status: "done", createdAt: 2 })
    store.putMessage({ ...message("u2"), path: "b.ts", role: "user", status: "done", createdAt: 3 })
    store.putMessage({ ...message("u3"), path: "b.ts", role: "user", status: "queued", createdAt: 4 })
    expect(store.listOtherUserMessages!("o-r-1", "a.ts").map((m) => m.id)).toEqual(["u2"])

    store.recordSession({ agent: "claude-code", sessionId: "s1", recordedAt: 100 })
    store.recordSession({ agent: "claude-code", sessionId: "s2", recordedAt: 200, discovered: true })
    expect(store.latestSessionByAgent!("claude-code")).toBe(100)
    expect(store.latestSessionByAgent!("opencode")).toBeNull()
    store.close()
  })
})
