/**
 * Push and pull. Every accepted change takes the next number of a per-user sequence while the
 * account row is locked, so numbers are committed in order and a pull cursor never skips one.
 * A push reads what it touches, merges in memory (merge.ts) and writes each table once.
 */
import type { Db, Query } from "./db.ts"
import { asUser } from "./db.ts"
import { accountReset, cursorReset } from "./errors.ts"
import { holds, merge, type Stored } from "./merge.ts"
import { LIMITS, parseChange, type Change, type Cursor, type Parsed, type Rejection } from "./schema.ts"

type Kind = Change["kind"]
const TABLES = {
  pr: { table: "prs", keys: ["pr_id"], columns: ["pr_id"] },
  fileState: { table: "file_states", keys: ["pr_id", "path"], columns: ["pr_id", "path"] },
  brief: { table: "briefs", keys: ["pr_id", "path", "chunk_key"], columns: ["pr_id", "path", "chunk_key"] },
  // pr_id is a column of every table; for chat it is not part of the key.
  chatMessage: { table: "chat_messages", keys: ["id"], columns: ["id", "pr_id"] },
} as const
const KINDS = Object.keys(TABLES) as Kind[]
const CHILDREN = ["fileState", "brief", "chatMessage"] as const

interface Row extends Stored {
  kind: Kind
  pr_id: string
  path?: string
  chunk_key?: string
  id?: string
  size: number
  deleted_at: string | null
}
interface DbRow {
  pr_id: string; path?: string; chunk_key?: string; id?: string
  data?: Record<string, unknown> | null; deleted: boolean; updated_at: string | number; seq: string | number; size: number; deleted_at: Date | string | null
}

const keyOf = (kind: Kind, r: { pr_id?: string; path?: string; chunk_key?: string; id?: string }) =>
  JSON.stringify([kind, ...TABLES[kind].keys.map((k) => r[k])])
const columnsOf = (c: Change) => ({
  pr_id: c.prId,
  ...("path" in c && { path: c.path }),
  ...("chunkKey" in c && { chunk_key: c.chunkKey }),
  ...("id" in c && { id: c.id }),
})
const utf8 = (s: string) => new TextEncoder().encode(s).byteLength
const jsonBytes = (data: object) => utf8(JSON.stringify(data))
const sizeOf = (kind: Kind, r: { pr_id?: string; path?: string; chunk_key?: string; id?: string }, data: object | null) =>
  utf8(TABLES[kind].columns.map((k) => r[k]).join("")) + (data ? jsonBytes(data) : 0)

export interface PushResult {
  status: "applied" | "unchanged" | "stale" | "rejected"
  /** Present when the cloud now holds exactly what was sent: use it as the next `base`. */
  seq?: number
  reason?: Rejection
  fields?: string[]
}

interface Account { epoch: string; seq: number; bytes: number; purged: number; live: number; total: number }

async function readAccountRow(q: Query, userId: string, lock: "update" | "share"): Promise<Account | undefined> {
  const { rows } = await q<{ epoch: string; seq: string; bytes: string; purged_seq: string; live_count: string | number; total_count: string | number }>(
    `select epoch, seq, bytes, purged_seq, live_count, total_count from accounts where user_id = $1 for ${lock}`, [userId],
  )
  const a = rows[0]
  if (!a) return undefined
  return { epoch: a.epoch, seq: Number(a.seq), bytes: Number(a.bytes), purged: Number(a.purged_seq), live: Number(a.live_count), total: Number(a.total_count) }
}

async function readAccount(q: Query, userId: string, accountId: string, lock: "update" | "share"): Promise<Account> {
  const a = await readAccountRow(q, userId, lock)
  if (!a || a.epoch !== accountId) throw accountReset()
  return a
}

/** Locks the account row for the rest of the transaction, verifying `accountId` when given. */
export async function lockAccount(q: Query, userId: string, accountId: string): Promise<Account>
export async function lockAccount(q: Query, userId: string): Promise<Account | undefined>
export async function lockAccount(q: Query, userId: string, accountId?: string): Promise<Account | undefined> {
  return accountId === undefined ? readAccountRow(q, userId, "update") : readAccount(q, userId, accountId, "update")
}

export async function push(
  db: Db, userId: string, accountId: string, cursor: string | Cursor, changes: unknown[], now: number,
  limits: { items?: number; bytes?: number } = {},
): Promise<PushResult[]> {
  const maxItems = limits.items ?? LIMITS.itemsPerUser
  const maxBytes = limits.bytes ?? LIMITS.syncBytesPerUser
  const at = typeof cursor === "string" ? Number(cursor) : cursor.seq
  const parsed: Parsed[] = changes.map((c) => parseChange(c, now))
  const valid = parsed.flatMap((p) => ("change" in p ? [p.change] : []))

  return asUser(db, userId, async (q) => {
    const account = await lockAccount(q, userId, accountId)
    if (at > account.seq) throw cursorReset("ahead")
    // Without the purged deletions, this Mac could push deleted records back.
    if (at < account.purged) throw cursorReset("expired")

    const rows = await load(q, userId, valid)
    // Tombstones have their own, higher cap: counted as records, they would make deleting useless.
    let live = account.live
    let total = account.total

    let seq = account.seq
    let bytes = account.bytes
    const dirty = new Set<Row>()
    const deletedPrs = new Set<string>()
    const takenPrs = new Set<string>()
    // Known before anything is applied, so no change that comes ahead of the PR lands in the other one.
    for (const c of valid) {
      if (c.kind !== "pr" || c.deleted || valid.some((d) => d.kind === "pr" && d.deleted && d.prId === c.prId)) continue
      const stored = rows.get(keyOf("pr", columnsOf(c)))
      if (stored && !stored.deleted && !sameRepo(stored.data!, c.data)) takenPrs.add(c.prId)
    }
    const deletedAt = new Date(now).toISOString()
    const childrenOf = (prId: string) =>
      CHILDREN.flatMap((kind) => [...rows.values()].filter((r) => r.kind === kind && r.pr_id === prId && !r.deleted).sort((a, b) => a.seq - b.seq))

    function apply(c: Change): PushResult {
      const columns = columnsOf(c)
      const key = keyOf(c.kind, columns)
      const old = rows.get(key)
      const pr = c.kind === "pr" ? old : rows.get(keyOf("pr", columns))
      if (c.kind === "pr" && !c.deleted && pr && !pr.deleted && !sameRepo(pr.data!, c.data)) takenPrs.add(c.prId)
      if (takenPrs.has(c.prId)) return { status: "rejected", reason: "pr_id_taken" }
      // Nothing goes under a deleted PR until the PR itself is pushed again.
      if (c.kind !== "pr" && !c.deleted && pr?.deleted) return { status: "stale" }

      const merged = merge(old, c)
      if (merged.status !== "applied") return { status: merged.status, ...(old && holds(old, c) && { seq: old.seq }) }

      // Each push is small enough, but the merged record must be too, or no Mac could send it back.
      if (old && merged.data && jsonBytes(merged.data) > Math.max(LIMITS.itemBytes, old.data ? jsonBytes(old.data) : 0)) return { status: "rejected", reason: "too_large" }

      const size = sizeOf(c.kind, columns, merged.data)
      const revives = !merged.deleted && (!old || old.deleted)
      const delta = size - (old?.size ?? 0)
      // Deleting something that exists is never refused for space.
      const frees = c.deleted && (old !== undefined || (c.kind === "pr" && childrenOf(c.prId).length > 0))
      if (!frees) {
        if ((revives && live >= maxItems) || (!old && total >= 2 * maxItems)) return { status: "rejected", reason: "item_limit" }
        if (delta > 0 && bytes + delta > maxBytes) return { status: "rejected", reason: "quota" }
      }
      if (!old) total++
      if (revives) live++
      else if (merged.deleted && old && !old.deleted) live--
      bytes += delta
      const row: Row = {
        ...columns, kind: c.kind, data: merged.data, deleted: merged.deleted, updatedAt: merged.updatedAt,
        seq: ++seq, size, deleted_at: merged.deleted ? deletedAt : null,
      }
      if (old) dirty.delete(old)
      rows.set(key, row)
      dirty.add(row)

      if (c.kind === "pr" && c.deleted) {
        deletedPrs.add(c.prId)
        for (const child of childrenOf(c.prId)) {
          const gone: Row = {
            ...child, data: null, deleted: true, updatedAt: Math.max(child.updatedAt, merged.updatedAt),
            seq: ++seq, size: sizeOf(child.kind, child, null), deleted_at: deletedAt,
          }
          bytes += gone.size - child.size
          live--
          dirty.delete(child)
          rows.set(keyOf(child.kind, child), gone)
          dirty.add(gone)
        }
      }
      return { status: "applied", ...(holds(row, c) && { seq: row.seq }) }
    }

    const results = parsed.map((p): PushResult => ("change" in p ? apply(p.change) : { status: "rejected", reason: p.reason, ...(p.fields && { fields: p.fields }) }))

    await write(q, userId, [...dirty])
    if (deletedPrs.size) await revokePrLinks(q, userId, [...deletedPrs])
    const purged = await purge(q, userId, new Date(now - LIMITS.tombstoneDays * 86_400_000).toISOString())
    bytes -= purged.bytes
    total -= purged.purged
    if (seq !== account.seq || bytes !== account.bytes || live !== account.live || total !== account.total || purged.seq > account.purged) {
      await q(
        "update accounts set seq = $2, bytes = $3, purged_seq = greatest(purged_seq, $4::bigint), live_count = $5, total_count = $6 where user_id = $1",
        [userId, seq, bytes, purged.seq, live, total],
      )
    }
    return results
  })
}

/** GitHub names are case-insensitive. */
const sameRepo = (a: Record<string, unknown>, b: { owner: string; repo: string }) =>
  String(a.owner).toLowerCase() === b.owner.toLowerCase() && String(a.repo).toLowerCase() === b.repo.toLowerCase()

/** Everything the batch can read: the rows it names, their PRs, and the children of PRs it deletes. */
async function load(q: Query, userId: string, changes: Change[]): Promise<Map<string, Row>> {
  const rows = new Map<string, Row>()
  const add = (kind: Kind, found: DbRow[]) => {
    for (const { updated_at, seq, deleted_at, data, ...r } of found) {
      const key = keyOf(kind, r)
      if (!rows.has(key)) rows.set(key, { ...r, kind, data: data ?? null, updatedAt: Number(updated_at), seq: Number(seq), deleted_at: deleted_at ? new Date(deleted_at).toISOString() : null })
    }
  }
  const state = "deleted, updated_at, seq, size, deleted_at"

  if (changes.length) {
    add("pr", (await q<DbRow>(`select pr_id, data, ${state} from prs where user_id = $1 and pr_id in (select jsonb_array_elements_text($2::jsonb))`,
      [userId, JSON.stringify([...new Set(changes.map((c) => c.prId))])])).rows)
  }
  for (const kind of CHILDREN) {
    const wanted = changes.filter((c) => c.kind === kind).map(columnsOf)
    if (!wanted.length) continue
    const { table, keys, columns } = TABLES[kind]
    add(kind, (await q<DbRow>(
      `select ${columns.map((c) => `t.${c}`).join(", ")}, t.data, t.deleted, t.updated_at, t.seq, t.size, t.deleted_at from ${table} t
       where t.user_id = $1 and (${keys.map((k) => `t.${k}`).join(", ")}) in
         (select ${keys.join(", ")} from jsonb_to_recordset($2::jsonb) as k(${keys.map((k) => `${k} text`).join(", ")}))`,
      [userId, JSON.stringify(wanted)],
    )).rows)
  }
  const doomed = JSON.stringify([...new Set(changes.filter((c) => c.kind === "pr" && c.deleted).map((c) => c.prId))])
  if (doomed !== "[]") {
    for (const kind of CHILDREN) {
      const { table, columns } = TABLES[kind]
      // Without their data: they are only going to be emptied.
      add(kind, (await q<DbRow>(
        `select ${columns.join(", ")}, ${state} from ${table} where user_id = $1 and not deleted and pr_id in (select jsonb_array_elements_text($2::jsonb))`,
        [userId, doomed],
      )).rows)
    }
  }
  return rows
}

async function write(q: Query, userId: string, dirty: Row[]): Promise<void> {
  for (const kind of KINDS) {
    const rows = dirty.filter((r) => r.kind === kind)
    if (!rows.length) continue
    const { table, keys, columns } = TABLES[kind]
    const values = ["data", "deleted", "updated_at", "seq", "size", "deleted_at"]
    const types = ["jsonb", "boolean", "bigint", "bigint", "integer", "timestamptz"]
    const all = [...columns, ...values]
    await q(
      `insert into ${table} (user_id, ${all.join(", ")})
       select $1, ${all.join(", ")} from jsonb_to_recordset($2::jsonb)
         as r(${[...columns.map((c) => `${c} text`), ...values.map((v, i) => `${v} ${types[i]}`)].join(", ")})
       on conflict (user_id, ${keys.join(", ")}) do update set ${values.map((v) => `${v} = excluded.${v}`).join(", ")}`,
      [userId, JSON.stringify(rows.map(({ updatedAt, kind: _, ...r }) => ({ ...r, updated_at: updatedAt })))],
    )
  }
}

/** A deleted PR's published links stop working, and its stored contexts go. */
async function revokePrLinks(q: Query, userId: string, prIds: string[]): Promise<void> {
  const params = [userId, JSON.stringify(prIds)]
  const these = "user_id = $1 and pr_id in (select jsonb_array_elements_text($2::jsonb))"
  await q(`update context_links set revoked_at = now(), snapshot_id = null where ${these} and revoked_at is null`, params)
  await q(`delete from context_snapshots where ${these}`, params)
}

/** Removes tombstones deleted before `before`; returns what they held, how many went, and the newest of them. */
async function purge(q: Query, userId: string, before: string): Promise<{ seq: number; bytes: number; purged: number }> {
  const names = KINDS.map((k) => TABLES[k].table)
  const { rows } = await q<{ seq: string; bytes: string; purged: string }>(
    `with ${names.map((t) => `p_${t} as (delete from ${t} where user_id = $1 and deleted and deleted_at < $2 returning seq, size)`).join(", ")}
     select coalesce(max(seq), 0) as seq, coalesce(sum(size), 0) as bytes, count(*) as purged from (${names.map((t) => `select seq, size from p_${t}`).join(" union all ")}) p`,
    [userId, before],
  )
  return { seq: Number(rows[0]!.seq), bytes: Number(rows[0]!.bytes), purged: Number(rows[0]!.purged) }
}

interface PullRow {
  kind: Kind; pr_id: string; path: string | null; chunk_key: string | null; id: string | null
  data: Record<string, unknown> | null; deleted: boolean; updated_at: string | number; seq: string | number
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

/** A stored row in the shape it was pushed, plus its `seq`. */
export function toChange(r: PullRow) {
  let data = r.data
  let updatedAt = Number(r.updated_at)
  // A PR's plain fields have their own time, which is what a client sends back.
  if (r.kind === "pr" && data) {
    const { at, ...rest } = data as { at: Record<string, number> }
    const { record, ...times } = at
    updatedAt = record!
    data = { ...rest, ...(Object.keys(times).length && { at: times }) }
  }
  return {
    kind: r.kind,
    prId: r.pr_id,
    ...(r.path !== null && { path: r.path }),
    ...(r.chunk_key !== null && { chunkKey: r.chunk_key }),
    ...(r.id !== null && { id: r.id }),
    updatedAt,
    seq: Number(r.seq),
    deleted: r.deleted,
    ...(!r.deleted && { data }),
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

export async function pull(db: Db, userId: string, accountId: string, cursor: Cursor, limit: number) {
  return asUser(db, userId, async (q) => {
    // Shared lock: no push can commit, or purge a deletion, between this and reading the changes.
    const account = await readAccount(q, userId, accountId, "share")
    if (cursor.seq > account.seq) throw cursorReset("ahead")
    // A pull from 0 needs no tombstones, and one under way carries the purge point it started with.
    if (cursor.seq > 0 && cursor.seq < account.purged && cursor.mark !== account.purged) throw cursorReset("expired")
    const page = await changesAfter(q, userId, cursor.seq, limit)
    const next = !page.hasMore ? String(Math.max(page.cursor, account.seq)) : page.cursor < account.purged ? `${page.cursor}.${account.purged}` : String(page.cursor)
    return { accountId: account.epoch, changes: page.changes, cursor: next, hasMore: page.hasMore }
  })
}
