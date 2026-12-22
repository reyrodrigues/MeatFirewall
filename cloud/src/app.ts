import { Hono, type Context } from "hono"
import { z } from "zod"
import { deleteAccount, exportAccount, me } from "./account.ts"
import type { VerifyToken } from "./auth.ts"
import { readJson } from "./body.ts"
import type { Config } from "./config.ts"
import { list, publish, resolve, revoke } from "./contexts.ts"
import type { Db } from "./db.ts"
import { HttpError, invalid, notFound, rateLimited, unauthorized } from "./errors.ts"
import { errorKind, type Log } from "./logger.ts"
import { pageRoutes } from "./pages/routes.ts"
import type { RateLimiter } from "./ratelimit.ts"
import { contextRequest, LIMITS, pullQuery, pushRequest } from "./schema.ts"
import { pull, push } from "./sync.ts"

export interface Deps {
  config: Config
  db: Db
  verifyToken: VerifyToken
  /** Keyed by signed-in user. */
  userLimit: RateLimiter
  /** Keyed by client address, for requests before or without sign-in. */
  ipLimit: RateLimiter
  log: Log
  /** Calls to the Neon Auth server from the sign-in pages. */
  fetch: typeof fetch
}
export type Env = { Variables: { userId: string } }

const parse = <T extends z.ZodType>(schema: T, value: unknown): z.output<T> => {
  const res = schema.safeParse(value)
  if (res.success) return res.data
  // Field names only: the values could be review text.
  throw invalid("Some fields are missing or wrong", { fields: [...new Set(res.error.issues.slice(0, 10).map((i) => i.path.join(".")))] })
}

export const clientIp = (c: Context) => c.req.header("cf-connecting-ip") ?? "unknown"

export function createApp(deps: Deps) {
  const app = new Hono<Env>()

  app.use("*", async (c, next) => {
    const started = Date.now()
    await next()
    const h = c.res.headers
    h.set("strict-transport-security", "max-age=63072000; includeSubDomains")
    h.set("x-content-type-options", "nosniff")
    h.set("x-frame-options", "DENY")
    h.set("cross-origin-resource-policy", "same-origin")
    h.set("cross-origin-opener-policy", "same-origin")
    if (!h.has("cache-control")) h.set("cache-control", "no-store")
    if (!h.has("content-security-policy")) h.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'")
    if (!h.has("referrer-policy")) h.set("referrer-policy", "no-referrer")
    // The route pattern, never the path or query.
    deps.log({ method: c.req.method, route: c.req.routePath, status: c.res.status, ms: Date.now() - started, ...(c.error && !(c.error instanceof HttpError) && { error: errorKind(c.error) }) })
  })

  app.onError((err, c) => {
    const e = err instanceof HttpError ? err : new HttpError(500, "internal", "Something went wrong")
    return c.json({ error: { code: e.code, message: e.message, ...(e.details && { details: e.details }) } }, e.status)
  })
  app.notFound((c) => c.json({ error: { code: "not_found", message: "Not found" } }, 404))

  app.use("*", async (c, next) => {
    if (!(await deps.ipLimit.allow(`ip:${clientIp(c)}`))) throw rateLimited()
    await next()
  })

  // Anonymous: the link token is the credential. In a header so it stays out of URLs and logs.
  app.get("/v1/contexts/resolve", async (c) =>
    c.body(await resolve(deps.db, c.req.header("x-meatfirewall-link") ?? ""), 200, { "content-type": "application/json; charset=UTF-8" }),
  )

  const api = new Hono<Env>()
  api.use("*", async (c, next) => {
    const token = /^Bearer ([A-Za-z0-9._-]{1,4096})$/.exec(c.req.header("authorization") ?? "")?.[1]
    if (!token) throw unauthorized()
    const { userId } = await deps.verifyToken(token)
    if (!(await deps.userLimit.allow(`user:${userId}`))) throw rateLimited()
    c.set("userId", userId)
    await next()
  })

  api.get("/me", async (c) => c.json(await me(deps.db, c.get("userId"), deps.config.syncBytes)))
  api.delete("/me", async (c) => {
    await deleteAccount(deps.db, c.get("userId"))
    return c.body(null, 204)
  })
  api.get("/me/export", (c) => {
    const stream = exportAccount(deps.db, c.get("userId"), (err) => deps.log({ method: "GET", route: "/v1/me/export", status: 500, ms: 0, error: errorKind(err) }))
    return c.body(stream, 200, { "content-type": "application/x-ndjson", "content-disposition": 'attachment; filename="meatfirewall-export.ndjson"' })
  })

  api.post("/sync/push", async (c) => {
    const body = parse(pushRequest, await readJson(c.req.raw, LIMITS.pushBytes))
    const results = await push(deps.db, c.get("userId"), body.accountId, body.cursor, body.changes, Date.now(), { bytes: deps.config.syncBytes })
    return c.json({ results })
  })
  api.get("/sync/pull", async (c) => {
    const { accountId, cursor, limit } = parse(pullQuery, c.req.query())
    return c.json(await pull(deps.db, c.get("userId"), accountId, cursor, limit))
  })

  api.post("/contexts", async (c) => {
    // The envelope may be a little larger than the 5 MB context inside it.
    const body = parse(contextRequest, await readJson(c.req.raw, LIMITS.contextBytes + 64 * 1024))
    return c.json(await publish(deps.db, c.get("userId"), body), 201)
  })
  api.get("/contexts", async (c) => c.json({ links: await list(deps.db, c.get("userId")) }))
  api.delete("/contexts/:id", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"))
    if (!id.success) throw notFound()
    await revoke(deps.db, c.get("userId"), id.data)
    return c.body(null, 204)
  })

  app.route("/auth", pageRoutes(deps))
  app.route("/v1", api)
  return app
}
