/**
 * Full review contexts and the links that open them. A link token is 256 random bits, shown once
 * and stored only as a SHA-256 hash. Anyone holding a live link can read its context.
 */
import type { Db, Query } from "./db.ts"
import { asLinkHolder, asUser } from "./db.ts"
import { notFound, tooLarge } from "./errors.ts"
import { LIMITS } from "./schema.ts"
import { lockAccount } from "./sync.ts"

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
export const sha256 = async (data: Uint8Array<ArrayBuffer> | string) =>
  hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? new TextEncoder().encode(data) : data))

export const newToken = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/

const gzip = async (data: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())
const utf8Decoder = new TextDecoder("utf-8", { fatal: true })
/** Decompresses and verifies stored context JSON without parsing it into JS objects. */
export async function gunzipVerifiedJson(data: Uint8Array, expectedSha256: string): Promise<string> {
  const bytes = new Uint8Array(await new Response(new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
  if ((await sha256(bytes)) !== expectedSha256) throw new Error("Stored context failed integrity check")
  const text = utf8Decoder.decode(bytes)
  if (!text.startsWith("{") || !text.endsWith("}")) throw new Error("Stored context is not a JSON object")
  return text
}

export async function publish(
  db: Db, userId: string,
  input: { accountId: string; prId: string; context: Record<string, unknown>; expiresInDays: number },
  quota: { snapshots: number; bytes: number; links: number } = { snapshots: LIMITS.snapshotsPerUser, bytes: LIMITS.snapshotBytesPerUser, links: LIMITS.linksPerSnapshot },
) {
  const plain = new TextEncoder().encode(JSON.stringify(input.context))
  if (plain.byteLength > LIMITS.contextBytes) throw tooLarge("The review context is over 5 MB")
  const [hash, content] = await Promise.all([sha256(plain), gzip(plain)])
  const token = newToken()
  const tokenHash = await sha256(token)
  const expiresAt = new Date(Date.now() + input.expiresInDays * 86_400_000)

  return asUser(db, userId, async (q) => {
    await lockAccount(q, userId, input.accountId) // also serialises the quota checks
    await removeExpired(q, userId)
    let snapshotId = (await q<{ id: string }>(
      "select id from context_snapshots where user_id = $1 and content_sha256 = $2 and pr_id = $3 limit 1",
      [userId, hash, input.prId],
    )).rows[0]?.id
    if (snapshotId) {
      const links = (await q<{ n: string }>("select count(*) as n from context_links where user_id = $1 and snapshot_id = $2", [userId, snapshotId])).rows[0]!.n
      if (Number(links) >= quota.links) throw tooLarge("This context has too many links. Revoke one first")
    } else {
      const used = (await q<{ n: string; bytes: string }>("select count(*) as n, coalesce(sum(octet_length(content)), 0) as bytes from context_snapshots where user_id = $1", [userId])).rows[0]!
      if (Number(used.n) >= quota.snapshots || Number(used.bytes) + content.byteLength > quota.bytes) throw tooLarge("Too many published contexts. Revoke some first")
      snapshotId = (await q<{ id: string }>(
        "insert into context_snapshots (user_id, pr_id, content, content_sha256, size_bytes) values ($1, $2, $3, $4, $5) returning id",
        [userId, input.prId, content, hash, plain.byteLength],
      )).rows[0]!.id
    }
    const link = (await q<{ id: string }>(
      "insert into context_links (user_id, pr_id, snapshot_id, token_hash, expires_at) values ($1, $2, $3, $4, $5) returning id",
      [userId, input.prId, snapshotId, tokenHash, expiresAt.toISOString()],
    )).rows[0]!
    return { id: link.id, token, expiresAt: expiresAt.toISOString() }
  })
}

/** Expired links open nothing, so they and the contexts only they pointed at count for nothing. */
async function removeExpired(q: Query, userId: string): Promise<void> {
  await q("delete from context_links where user_id = $1 and expires_at <= now()", [userId])
  await q(
    `delete from context_snapshots s where s.user_id = $1
       and not exists (select 1 from context_links l where l.user_id = $1 and l.snapshot_id = s.id)`,
    [userId],
  )
}

/** Every link that has not been cleared away, live ones first. Tokens cannot be shown again. */
export async function list(db: Db, userId: string) {
  return asUser(db, userId, async (q) => {
    const { rows } = await q<{ id: string; pr_id: string; created_at: Date | string; expires_at: Date | string; revoked_at: Date | string | null }>(
      `select id, pr_id, created_at, expires_at, revoked_at from context_links where user_id = $1
       order by (revoked_at is not null), created_at, id limit $2`,
      [userId, LIMITS.linksListed],
    )
    const iso = (d: Date | string) => new Date(d).toISOString()
    return rows.map((r) => ({ id: r.id, prId: r.pr_id, createdAt: iso(r.created_at), expiresAt: iso(r.expires_at), revokedAt: r.revoked_at ? iso(r.revoked_at) : null }))
  })
}

/** Stops the link working and deletes the stored context once nothing points at it. */
export async function revoke(db: Db, userId: string, linkId: string): Promise<void> {
  await asUser(db, userId, async (q) => {
    // Same lock order as publish, so a revoke cannot delete a snapshot a new link is about to use.
    await lockAccount(q, userId)
    const link = (await q<{ snapshot_id: string | null }>("select snapshot_id from context_links where user_id = $1 and id = $2", [userId, linkId])).rows[0]
    if (!link) throw notFound()
    if (!link.snapshot_id) return // already revoked
    await q("update context_links set revoked_at = now(), snapshot_id = null where user_id = $1 and id = $2", [userId, linkId])
    await q(
      `delete from context_snapshots s where s.user_id = $1 and s.id = $2
         and not exists (select 1 from context_links l where l.user_id = $1 and l.snapshot_id = s.id)`,
      [userId, link.snapshot_id],
    )
  })
}

/** Unknown, revoked and expired links are indistinguishable. Returns ready-to-send JSON. */
export async function resolve(db: Db, token: string): Promise<string> {
  if (!TOKEN_SHAPE.test(token)) throw notFound()
  const tokenHash = await sha256(token)
  const row = await asLinkHolder(db, tokenHash, async (q) =>
    (await q<{ content: Uint8Array; content_sha256: string; created_at: Date | string; expires_at: Date | string }>(
      `select s.content, s.content_sha256, s.created_at, l.expires_at from context_links l join context_snapshots s on s.id = l.snapshot_id
       where l.token_hash = $1 and l.revoked_at is null and l.expires_at > now()`,
      [tokenHash],
    )).rows[0],
  )
  if (!row) throw notFound()
  const contextJson = await gunzipVerifiedJson(row.content, row.content_sha256)
  return `{"context":${contextJson},"createdAt":${JSON.stringify(new Date(row.created_at).toISOString())},"expiresAt":${JSON.stringify(new Date(row.expires_at).toISOString())}}`
}
