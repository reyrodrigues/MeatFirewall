/**
 * Database access. Data is only reachable through `asUser` and `asLinkHolder`, which drop to the
 * restricted role and set the identity for one transaction. Transaction-local settings are
 * discarded at commit or rollback, so a pooled connection never carries a user to the next request.
 */
export interface Query {
  <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; count: number }>
}
export interface Db {
  /** Runs `fn` in one transaction on one connection; rolls back if it throws. */
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>
}

async function scoped<T>(db: Db, setting: "app.user_id" | "app.link_hash", value: string, fn: (q: Query) => Promise<T>): Promise<T> {
  if (!value) throw new Error("Refusing to open a transaction without an identity")
  return db.tx(async (q) => {
    await q("set local role mf_api")
    await q("select set_config($1, $2, true)", [setting, value])
    return fn(q)
  })
}

export const asUser = <T>(db: Db, userId: string, fn: (q: Query) => Promise<T>) => scoped(db, "app.user_id", userId, fn)
export const asLinkHolder = <T>(db: Db, tokenHash: string, fn: (q: Query) => Promise<T>) => scoped(db, "app.link_hash", tokenHash, fn)
