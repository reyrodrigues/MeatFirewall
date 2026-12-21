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

// Public keys only; safe to share between requests, and saves a fetch on each one.
const keySets = new Map<string, JWTVerifyGetKey>()

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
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
      return await app.fetch(request)
    } catch (err) {
      consoleLog({ method: request.method, route: "startup", status: 500, ms: 0, error: errorKind(err) })
      return Response.json({ error: { code: "internal", message: "Something went wrong" } }, { status: 500 })
    }
  },
}
