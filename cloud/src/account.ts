import type { Db } from "./db.ts"
import { asUser } from "./db.ts"
import { gunzipVerifiedJson } from "./contexts.ts"
import { LIMITS } from "./schema.ts"
import { changesAfter } from "./sync.ts"

/** Returns the account, creating it on first use. This is the only thing that creates one. */
export async function me(db: Db, userId: string, syncBytesLimit: number) {
  return asUser(db, userId, async (q) => {
    await q("insert into accounts (user_id) values ($1) on conflict (user_id) do nothing", [userId])
    const a = (await q<{ epoch: string; created_at: Date | string; bytes: string }>("select epoch, created_at, bytes from accounts where user_id = $1", [userId])).rows[0]!
    return { userId, accountId: a.epoch, createdAt: new Date(a.created_at).toISOString(), syncBytes: Number(a.bytes), syncBytesLimit }
  })
}

/** Every table cascades from accounts. The Neon Auth identity itself is not ours to delete. */
export async function deleteAccount(db: Db, userId: string): Promise<void> {
  await asUser(db, userId, (q) => q("delete from accounts where user_id = $1", [userId]))
}

const SNAPSHOT_BATCH = 5

/**
 * The whole account as newline-delimited JSON, read a page at a time so memory stays small.
 * The last line is {"type":"end"}; a file without it is incomplete.
 */
export function exportAccount(db: Db, userId: string, onError: (err: unknown) => void): ReadableStream<Uint8Array> {
  async function* lines(): AsyncGenerator<string> {
    const account = await asUser(db, userId, async (q) =>
      (await q<{ created_at: Date | string }>("select created_at from accounts where user_id = $1", [userId])).rows[0])
    yield JSON.stringify({ type: "account", userId, createdAt: account ? new Date(account.created_at).toISOString() : null })

    for (let cursor = 0, more = true; more; ) {
      const page = await asUser(db, userId, (q) => changesAfter(q, userId, cursor, LIMITS.pullMax))
      for (const change of page.changes) yield JSON.stringify({ type: "change", ...change })
      cursor = page.cursor
      more = page.hasMore
    }

    const none = "00000000-0000-0000-0000-000000000000"
    for (let after = none; ; ) {
      const rows = await asUser(db, userId, async (q) =>
        (await q<{ id: string; pr_id: string; content: Uint8Array; content_sha256: string; created_at: Date | string }>(
          "select id, pr_id, content, content_sha256, created_at from context_snapshots where user_id = $1 and id > $2 order by id limit $3",
          [userId, after, SNAPSHOT_BATCH],
        )).rows)
      if (!rows.length) break
      after = rows[rows.length - 1]!.id
      for (const row of rows) {
        const contextJson = await gunzipVerifiedJson(row.content, row.content_sha256)
        yield `{"type":"snapshot","id":${JSON.stringify(row.id)},"prId":${JSON.stringify(row.pr_id)},"createdAt":${JSON.stringify(new Date(row.created_at).toISOString())},"context":${contextJson}}`
      }
    }

    for (let after = none; ; ) {
      const rows = await asUser(db, userId, async (q) =>
        (await q<{ id: string; pr_id: string; snapshot_id: string | null; created_at: Date; expires_at: Date; revoked_at: Date | null }>(
          "select id, pr_id, snapshot_id, created_at, expires_at, revoked_at from context_links where user_id = $1 and id > $2 order by id limit 200", [userId, after],
        )).rows)
      if (!rows.length) break
      after = rows[rows.length - 1]!.id
      for (const r of rows) {
        yield JSON.stringify({ type: "link", id: r.id, prId: r.pr_id, snapshotId: r.snapshot_id, createdAt: r.created_at, expiresAt: r.expires_at, revokedAt: r.revoked_at })
      }
    }
    yield '{"type":"end"}'
  }

  const source = lines()
  const encoder = new TextEncoder()
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await source.next()
        if (next.done) controller.close()
        else controller.enqueue(encoder.encode(next.value + "\n"))
      } catch (err) {
        onError(err)
        controller.error(new Error("Export failed"))
      }
    },
    async cancel() {
      await source.return(undefined)
    },
  })
}
