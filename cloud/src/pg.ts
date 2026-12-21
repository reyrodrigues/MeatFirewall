import pg from "pg"
import type { Db, Query } from "./db.ts"

/** One client per transaction. Hyperdrive does the real pooling, in transaction mode. */
export function pgDb(connectionString: string): Db {
  return {
    async tx(fn) {
      const client = new pg.Client({ connectionString })
      await client.connect()
      try {
        await client.query("begin")
        const q: Query = async <T>(sql: string, params?: unknown[]) => {
          const res = await client.query(sql, params)
          return { rows: res.rows as T[], count: res.rowCount ?? 0 }
        }
        const out = await fn(q)
        await client.query("commit")
        return out
      } catch (err) {
        await client.query("rollback").catch(() => {})
        throw err
      } finally {
        await client.end()
      }
    },
  }
}
