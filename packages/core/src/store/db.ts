import { Database, SQLiteError } from "bun:sqlite"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs"
import path from "node:path"
import { AppError } from "@meatfirewall/shared"
import type { Clock } from "../ports.ts"
import { MIGRATIONS, type Migration } from "./migrations.ts"

export const DB_FILE = "app.db"

export interface OpenDbOptions {
  home: string
  clock: Clock
  migrations?: readonly Migration[]
  busyTimeoutMs?: number
}

const isBusy = (err: unknown) => err instanceof SQLiteError && Boolean(err.code?.startsWith("SQLITE_BUSY"))

/** SQLite failures become AppError; anything else (including errors from callbacks) passes through. */
export function mapDbError(err: unknown): unknown {
  if (!(err instanceof SQLiteError)) return err
  if (isBusy(err)) return new AppError("timeout", "The database is busy in another process. Try again.")
  if (err.code === "SQLITE_CONSTRAINT_FOREIGNKEY") return new AppError("not_found", "That pull request is not in MeatFirewall.")
  return new AppError("internal", `Database error: ${err.message}`, { sqlite: err.code })
}

const userVersion = (db: Database) => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version

function refuseNewer(version: number, latest: number): void {
  if (version <= latest) return
  throw new AppError("conflict", "MeatFirewall's data was written by a newer version of the app. Update MeatFirewall to open it.", {
    schemaVersion: version,
    supported: latest,
  })
}

function migrate(db: Database, file: string, clock: Clock, migrations: readonly Migration[]): void {
  const latest = migrations.at(-1)?.version ?? 0
  const before = userVersion(db)
  refuseNewer(before, latest)
  if (before === latest) return
  if (before > 0) {
    const backup = `${file}.v${before}-${clock.now()}-${process.pid}.bak`
    db.query("VACUUM INTO ?").run(backup)
    chmodSync(backup, 0o600)
  }
  // All pending steps commit together: a crash leaves the old version whole.
  db.transaction(() => {
    const current = userVersion(db) // another process may have migrated while we waited
    refuseNewer(current, latest)
    for (const m of migrations) {
      if (m.version <= current) continue
      m.up(db)
      db.exec(`PRAGMA user_version = ${Math.trunc(m.version)}`)
    }
  }).immediate()
}

/** Opens (creating or migrating) <home>/app.db. */
export function openDatabase(opts: OpenDbOptions): { db: Database; file: string } {
  const busy = Math.max(0, Math.trunc(opts.busyTimeoutMs ?? 5000))
  const migrations = opts.migrations ?? MIGRATIONS
  mkdirSync(opts.home, { recursive: true, mode: 0o700 })
  chmodSync(opts.home, 0o700)
  const file = path.join(opts.home, DB_FILE)
  // Only when absent: closing any descriptor of an open database drops this process's locks.
  if (!existsSync(file)) closeSync(openSync(file, "a", 0o600))
  chmodSync(file, 0o600) // SQLite gives -wal and -shm the same mode

  const deadline = Date.now() + busy
  for (;;) {
    let db: Database | undefined
    try {
      db = new Database(file, { create: false, readwrite: true })
      db.exec(`PRAGMA busy_timeout = ${busy}`)
      // Before anything that writes: a newer database must be left as it was.
      refuseNewer(userVersion(db), migrations.at(-1)?.version ?? 0)
      db.exec("PRAGMA journal_mode = WAL")
      // FULL: a power cut must not lose the record of a review that was just posted.
      db.exec("PRAGMA synchronous = FULL")
      db.exec("PRAGMA foreign_keys = ON")
      db.exec("PRAGMA secure_delete = ON")
      migrate(db, file, opts.clock, migrations)
      return { db, file }
    } catch (err) {
      db?.close()
      // Switching to WAL can report busy without waiting when two processes start together.
      if (isBusy(err) && Date.now() < deadline) {
        Bun.sleepSync(20)
        continue
      }
      if (err instanceof AppError) throw err
      if (err instanceof SQLiteError && (err.code?.startsWith("SQLITE_CORRUPT") || err.code === "SQLITE_NOTADB")) {
        throw new AppError("conflict", `MeatFirewall's database is damaged (${file}). Move it aside or restore a backup, then restart.`, {
          sqlite: err.code,
        })
      }
      throw new AppError("internal", `MeatFirewall could not open its database: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
