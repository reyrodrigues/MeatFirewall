import { z } from "zod"
import { LIMITS } from "./schema.ts"

const httpsUrl = z.url({ protocol: /^https$/ })
const loopback = z.url().refine((v) => {
  const u = new URL(v)
  return u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port !== "" && !u.search && !u.hash
}, "must be http://127.0.0.1:<port>/<path>")

const schema = z.object({
  /** Where this Worker is reached, e.g. https://cloud.example.com */
  PUBLIC_ORIGIN: httpsUrl.refine((v) => new URL(v).origin === v, "must be an origin with no path or trailing slash"),
  /** The branch's Neon Auth URL, which is also the token issuer. */
  NEON_AUTH_BASE_URL: httpsUrl.refine((v) => !v.endsWith("/"), "no trailing slash"),
  /** The resource registered on Neon's OAuth server: the `aud` of access tokens. */
  API_RESOURCE: httpsUrl,
  /** The desktop app's public OAuth client. */
  OAUTH_CLIENT_ID: z.string().min(1),
  /** Comma separated; must match the client's registration. */
  OAUTH_REDIRECT_URIS: z.string().transform((v) => v.split(",").map((s) => s.trim())).pipe(z.array(loopback).min(1).max(10)),
  /** Optional limit on each user's synced data, in bytes. */
  SYNC_BYTES_PER_USER: z.string().regex(/^[1-9]\d{0,14}$/).default(String(LIMITS.syncBytesPerUser)).transform(Number),
})

export interface Config {
  publicOrigin: string
  authBaseUrl: string
  apiResource: string
  clientId: string
  redirectUris: string[]
  syncBytes: number
}

/** Fails closed. The message names the bad variables, never their values. */
export function loadConfig(env: unknown): Config {
  const res = schema.safeParse(env)
  if (!res.success) throw new Error(`Bad configuration: ${res.error.issues.map((i) => i.path.join(".")).join(", ")}`)
  const e = res.data
  return { publicOrigin: e.PUBLIC_ORIGIN, authBaseUrl: e.NEON_AUTH_BASE_URL, apiResource: e.API_RESOURCE, clientId: e.OAUTH_CLIENT_ID, redirectUris: e.OAUTH_REDIRECT_URIS, syncBytes: e.SYNC_BYTES_PER_USER }
}
