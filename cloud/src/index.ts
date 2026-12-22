/** The Worker entry: wires the real database, key set and limiters into the app. */
import type { JWTVerifyGetKey } from "jose"
import { createApp } from "./app.ts"
import { remoteKeys, tokenVerifier } from "./auth.ts"
import { loadConfig } from "./config.ts"
import { consoleLog, errorKind } from "./logger.ts"
import { pgDb } from "./pg.ts"
import { bindingLimiter, type RateLimitBinding } from "./ratelimit.ts"

export interface WorkerEnv {
  HYPERDRIVE: { connectionString: string }
  USER_LIMIT: RateLimitBinding
  IP_LIMIT: RateLimitBinding
  [name: string]: unknown
}

// Public keys and compiled app; safe to share within an isolate while env stays identical.
const keySets = new Map<string, JWTVerifyGetKey>()
let cached: { key: string; userLimit: RateLimitBinding; ipLimit: RateLimitBinding; app: ReturnType<typeof createApp> } | undefined

const envKey = (env: WorkerEnv) =>
  JSON.stringify([
    env.PUBLIC_ORIGIN,
    env.NEON_AUTH_BASE_URL,
    env.API_RESOURCE,
    env.OAUTH_CLIENT_ID,
    env.OAUTH_REDIRECT_URIS,
    env.SYNC_BYTES_PER_USER,
    env.HYPERDRIVE?.connectionString,
  ])

function getApp(env: WorkerEnv) {
  const key = envKey(env)
  if (cached && cached.key === key && cached.userLimit === env.USER_LIMIT && cached.ipLimit === env.IP_LIMIT) {
    return cached.app
  }
  const config = loadConfig(env)
  let keys = keySets.get(config.authBaseUrl)
  if (!keys) keySets.set(config.authBaseUrl, (keys = remoteKeys(config.authBaseUrl)))
  const app = createApp({
    config,
    db: pgDb(env.HYPERDRIVE.connectionString),
    verifyToken: tokenVerifier({ issuer: config.authBaseUrl, audience: config.apiResource, clientId: config.clientId }, keys),
    userLimit: bindingLimiter(env.USER_LIMIT),
    ipLimit: bindingLimiter(env.IP_LIMIT),
    log: consoleLog,
    fetch: (input, init) => fetch(input, init),
  })
  cached = { key, userLimit: env.USER_LIMIT, ipLimit: env.IP_LIMIT, app }
  return app
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      return await getApp(env).fetch(request)
    } catch (err) {
      consoleLog({ method: request.method, route: "startup", status: 500, ms: 0, error: errorKind(err) })
      return Response.json({ error: { code: "internal", message: "Something went wrong" } }, { status: 500 })
    }
  },
}
