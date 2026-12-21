/**
 * Push and pull. Newest write wins per PR, file verdict and brief; chat is append-only.
 * Every accepted change takes the next number of a per-user sequence while the account row is
 * locked, so numbers are committed in order and a pull cursor never skips one.
 */
import type { Db, Query } from "./db.ts"
import { asUser } from "./db.ts"
import { accountReset, invalid, tooLarge } from "./errors.ts"
import { LIMITS, type Change } from "./schema.ts"

const TABLES = {
  pr: { table: "prs", keys: ["pr_id"] },
  fileState: { table: "file_states", keys: ["pr_id", "path"] },
  brief: { table: "briefs", keys: ["pr_id", "path", "chunk_key"] },
  chatMessage: { table: "chat_messages", keys: ["id"] },
} as const

const keyValues = (c: Change): string[] =>
  c.kind === "pr" ? [c.prId] : c.kind === "fileState" ? [c.prId, c.path] : c.kind === "brief" ? [c.prId, c.path, c.chunkKey] : [c.id]

export type PushStatus = "applied" | "unchanged" | "stale"

/** Locks the account row for the rest of the transaction and returns its sequence. */
export async function lockAccount(q: Query, userId: string, accountId: string): Promise<number> {
  const { rows } = await q<{ seq: string | number; epoch: string }>("select seq, epoch from accounts where user_id = $1 for update", [userId])
  const account = rows[0]
  if (!account || account.epoch !== accountId) throw accountReset()
  return Number(account.seq)
}

export async function push(db: Db, userId: string, accountId: string, changes: Change[], now: number, maxItems: number = LIMITS.itemsPerUser): Promise<PushStatus[]> {
  for (const c of changes) {
    if (c.updatedAt > now + LIMITS.clockSkewMs) throw invalid("A change is dated in the future. Check this Mac's clock")
    if (!c.deleted && new TextEncoder().encode(JSON.stringify(c.data)).byteLength > LIMITS.itemBytes) throw tooLarge("One item is too large to sync")
  }
  return asUser(db, userId, async (q) => {
    let seq = await lockAccount(q, userId, accountId)
    const before = seq
    let items = Number((await q<{ n: string }>(
      `select (select count(*) from prs where user_id = $1) + (select count(*) from file_states where user_id = $1)
            + (select count(*) from briefs where user_id = $1) + (select count(*) from chat_messages where user_id = $1) as n`,
      [userId],
    )).rows[0]!.n)

    const results: PushStatus[] = []
    for (const c of changes) {
      const { table, keys } = TABLES[c.kind]
      const values = keyValues(c)
      const data = c.deleted ? null : JSON.stringify(c.data)
      const where = keys.map((k, i) => `${k} = $${i + 2}`).join(" and ")
      const n = values.length + 2
      const old = (await q<{ updated_at: string | number; deleted: boolean; same: boolean }>(
        `select updated_at, deleted, data is not distinct from $${n}::jsonb as same from ${table} where user_id = $1 and ${where}`,
        [userId, ...values, data],
      )).rows[0]

      if (old && old.same && old.deleted === c.deleted && (c.kind === "chatMessage" || Number(old.updated_at) === c.updatedAt)) {
        results.push("unchanged")
        continue
      }
      // Ties go to what is already stored, so two devices end up agreeing.
      if (old && (c.kind === "chatMessage" || c.updatedAt <= Number(old.updated_at))) {
        results.push("stale")
        continue
      }
      if (c.kind !== "pr") {
        const dead = await q("select 1 from prs where user_id = $1 and pr_id = $2 and deleted and updated_at >= $3", [userId, c.prId, c.updatedAt])
        if (dead.rows.length) {
          results.push("stale")
          continue
        }
      }
      if (!old && ++items > maxItems) throw tooLarge("This account has reached its sync limit")

      // pr_id is a column of every table; for chat it is not part of the key.
      const columns = c.kind === "chatMessage" ? ["id", "pr_id"] : [...keys]
      const columnValues = c.kind === "chatMessage" ? [c.id, c.prId] : values
      const all = ["user_id", ...columns, "data", "deleted", "updated_at", "seq"]
      const params = [userId, ...columnValues, data, c.deleted, c.updatedAt, ++seq]
      await q(
        `insert into ${table} (${all.join(", ")}) values (${all.map((col, i) => `$${i + 1}${col === "data" ? "::jsonb" : ""}`).join(", ")})
         on conflict (user_id, ${keys.join(", ")}) do update set data = excluded.data, deleted = excluded.deleted, updated_at = excluded.updated_at, seq = excluded.seq`,
        params,
      )
      if (c.kind === "pr" && c.deleted) seq += await removeChildren(q, userId, c.prId, c.updatedAt, seq)
      results.push("applied")
    }
    if (seq !== before) await q("update accounts set seq = $2 where user_id = $1", [userId, seq])
    return results
  })
}

/** Tombstones everything under a deleted PR that is not newer than the deletion. */
async function removeChildren(q: Query, userId: string, prId: string, at: number, seq: number): Promise<number> {
  let added = 0
  for (const table of ["file_states", "briefs", "chat_messages"]) {
    const res = await q(
      `with target as (
         select ctid as row_id, row_number() over (order by seq) as n from ${table}
         where user_id = $1 and pr_id = $2 and not deleted and updated_at <= $3
       )
       update ${table} t set data = null, deleted = true, updated_at = $3, seq = $4::bigint + target.n
       from target where t.ctid = target.row_id returning 1`,
      [userId, prId, at, seq + added],
    )
    added += res.rows.length
  }
  return added
}

interface PullRow {
  kind: Change["kind"]; pr_id: string; path: string | null; chunk_key: string | null; id: string | null
  data: unknown; deleted: boolean; updated_at: string | number; seq: string | number
}

const PULL = `
  select * from (
    (select 'pr' as kind, pr_id, null::text as path, null::text as chunk_key, null::text as id, data, deleted, updated_at, seq from prs where user_id = $1 and seq > $2 order by seq limit $3)
    union all
    (select 'fileState', pr_id, path, null, null, data, deleted, updated_at, seq from file_states where user_id = $1 and seq > $2 order by seq limit $3)
    union all
    (select 'brief', pr_id, path, chunk_key, null, data, deleted, updated_at, seq from briefs where user_id = $1 and seq > $2 order by seq limit $3)
    union all
    (select 'chatMessage', pr_id, null, null, id, data, deleted, updated_at, seq from chat_messages where user_id = $1 and seq > $2 order by seq limit $3)
  ) c order by seq limit $3`

export function toChange(r: PullRow) {
  return {
    kind: r.kind,
    prId: r.pr_id,
    ...(r.path !== null && { path: r.path }),
    ...(r.chunk_key !== null && { chunkKey: r.chunk_key }),
    ...(r.id !== null && { id: r.id }),
    updatedAt: Number(r.updated_at),
    deleted: r.deleted,
    ...(!r.deleted && { data: r.data }),
  }
}

/** Changes after `cursor`, oldest first. Also used by the account export. */
export async function changesAfter(q: Query, userId: string, cursor: number, limit: number) {
  const { rows } = await q<PullRow>(PULL, [userId, cursor, limit + 1])
  const page = rows.slice(0, limit)
  return {
    changes: page.map(toChange),
    cursor: page.length ? Number(page[page.length - 1]!.seq) : cursor,
    hasMore: rows.length > limit,
  }
}

export async function pull(db: Db, userId: string, cursor: number, limit: number) {
  return asUser(db, userId, async (q) => {
    const account = (await q<{ epoch: string }>("select epoch from accounts where user_id = $1", [userId])).rows[0]
    if (!account) throw accountReset()
    const page = await changesAfter(q, userId, cursor, limit)
    return { accountId: account.epoch, changes: page.changes, cursor: String(page.cursor), hasMore: page.hasMore }
  })
}
