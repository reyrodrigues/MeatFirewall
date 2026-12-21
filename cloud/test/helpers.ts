/**
 * PGlite running the real migrations. It has one connection, which makes it the worst case for a
 * pool: every request reuses it. The session logs in as `mf_app`, an ordinary role like the one
 * the README has you create, so nothing here runs as superuser.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { PGlite } from "@electric-sql/pglite"
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT, type CryptoKey, type JWK } from "jose"
import { createApp, type Deps } from "../src/app.ts"
import { tokenVerifier } from "../src/auth.ts"
import type { Config } from "../src/config.ts"
import type { Db, Query } from "../src/db.ts"
import type { LogEntry } from "../src/logger.ts"
import { migrate } from "../src/migrate.ts"
import { memoryLimiter } from "../src/ratelimit.ts"

const dir = fileURLToPath(new URL("../migrations", import.meta.url))
export const migrations = () => readdirSync(dir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }))
export const TABLES = ["accounts", "prs", "file_states", "briefs", "chat_messages", "context_snapshots", "context_links"]
export const fixtureChanges = () => JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/6A/changes.json", import.meta.url)), "utf8")) as Record<string, any>[]

export async function testDb() {
  const pglite = new PGlite()
  await migrate({ exec: (sql) => pglite.exec(sql), query: (sql, params) => pglite.query(sql, params) }, migrations())
  await pglite.exec("create role mf_app login in role mf_api; set session authorization mf_app")

  let queue: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn)
    queue = run.catch(() => {})
    return run
  }
  const q: Query = async <T>(sql: string, params?: unknown[]) => {
    const res = await pglite.query<T>(sql, params)
    return { rows: res.rows, count: res.affectedRows ?? 0 }
  }
  const db: Db = {
    tx: (fn) =>
      exclusive(async () => {
        await pglite.exec("begin")
        try {
          const out = await fn(q)
          await pglite.exec("commit")
          return out
        } catch (err) {
          await pglite.exec("rollback")
          throw err
        }
      }),
  }
  /** As the database owner, outside the app: for looking at what is really stored. */
  const owner = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    exclusive(async () => {
      await pglite.exec("set session authorization postgres")
      try {
        const me = await pglite.query<{ s: boolean }>("select rolsuper as s from pg_roles where rolname = current_user")
        if (!me.rows[0]!.s) throw new Error("owner() is not the owner")
        return (await pglite.query<T>(sql, params)).rows
      } finally {
        await pglite.exec("set session authorization mf_app")
      }
    })
  const counts = async (userId: string) =>
    Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, Number((await owner<{ n: string }>(`select count(*) as n from ${t} where user_id = $1`, [userId]))[0]!.n)] as const)))
  return { pglite, db, owner, counts }
}

export const config: Config = {
  publicOrigin: "https://cloud.test",
  authBaseUrl: "https://auth.test/neondb/auth",
  apiResource: "https://cloud.test/v1",
  clientId: "desktop-client",
  redirectUris: ["http://127.0.0.1:47831/callback", "http://127.0.0.1:47832/callback"],
  syncBytes: 100 * 1024 * 1024,
}
export const rules = { issuer: config.authBaseUrl, audience: config.apiResource, clientId: config.clientId }

export async function signer(kid = "k1") {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true })
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA" }
  return { jwk, privateKey, kid }
}
export interface TokenOptions { iss?: string; aud?: string | string[]; client?: string; exp?: number; kid?: string; alg?: string }
export const sign = (key: CryptoKey | Uint8Array, sub: string, o: TokenOptions = {}) =>
  new SignJWT({ client_id: o.client ?? config.clientId, scope: "openid offline_access" })
    .setProtectedHeader({ alg: o.alg ?? "EdDSA", kid: o.kid ?? "k1" })
    .setSubject(sub)
    .setIssuer(o.iss ?? config.authBaseUrl)
    .setAudience(o.aud ?? [config.apiResource, `${config.authBaseUrl}/oauth2/userinfo`])
    .setIssuedAt()
    .setExpirationTime(o.exp ?? Math.floor(Date.now() / 1000) + 3600)
    .sign(key)

export async function harness(overrides: Partial<Deps> = {}, settings: Partial<Config> = {}) {
  const database = await testDb()
  const key = await signer()
  const logs: LogEntry[] = []
  const app = createApp({
    config: { ...config, ...settings },
    db: database.db,
    verifyToken: tokenVerifier(rules, createLocalJWKSet({ keys: [key.jwk] })),
    userLimit: memoryLimiter(100_000),
    ipLimit: memoryLimiter(100_000),
    log: (e) => logs.push(e),
    fetch: async () => { throw new Error("no network in tests") },
    ...overrides,
  })

  /** A signed-in client. `body` objects are sent as JSON. */
  async function client(userId: string) {
    const token = await sign(key.privateKey, userId)
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      app.request(`https://cloud.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }), ...headers },
        ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
      })
    const account = async () => ((await (await call("GET", "/v1/me")).json()) as { accountId: string }).accountId
    const accountId = await account()
    return {
      token, call, accountId, account,
      push: (changes: unknown[], id = accountId, cursor = "0") => call("POST", "/v1/sync/push", { accountId: id, cursor, changes }),
      pull: async (cursor = "0", limit = 200, id = accountId) => (await (await call("GET", `/v1/sync/pull?accountId=${id}&cursor=${cursor}&limit=${limit}`)).json()) as { changes: Record<string, any>[]; cursor: string; hasMore: boolean; accountId: string },
      publish: async (context: Record<string, unknown> = { v: 1, note: `context of ${userId}` }, id = accountId) =>
        (await (await call("POST", "/v1/contexts", { accountId: id, prId: "acme-widgets-7", context })).json()) as { id: string; token: string; expiresAt: string },
    }
  }
  const resolve = (token: string) => app.request("https://cloud.test/v1/contexts/resolve", { headers: { "x-meatfirewall-link": token } })
  return { ...database, app, key, logs, client, resolve }
}
export type Harness = Awaited<ReturnType<typeof harness>>
