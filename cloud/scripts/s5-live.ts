/**
 * Spike S5's live test (docs/decisions/S5.md): the desktop app's OAuth flow, by hand.
 *   NEON_AUTH_BASE_URL=… OAUTH_CLIENT_ID=… API_RESOURCE=… PUBLIC_ORIGIN=… bun cloud/scripts/s5-live.ts
 * Prints claims and status codes, never tokens or codes.
 */
import { createServer } from "node:http"
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose"

const need = (name: string) => process.env[name] ?? (() => { throw new Error(`Set ${name}`) })()
const issuer = need("NEON_AUTH_BASE_URL")
const clientId = need("OAUTH_CLIENT_ID")
const resource = need("API_RESOURCE")
const origin = need("PUBLIC_ORIGIN")
const port = Number(process.env.PORT ?? 47831)
const redirectUri = `http://127.0.0.1:${port}/callback`

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)))
const verifier = random()
const state = random()
const challenge = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))

const meta = (await (await fetch(`${issuer}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>
console.log("1. issuer matches:", meta.issuer === issuer, "| S256:", JSON.stringify(meta.code_challenge_methods_supported))

let answer: (params: URLSearchParams) => void
const callback = new Promise<URLSearchParams>((resolve) => { answer = resolve })
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", redirectUri)
  if (url.pathname !== "/callback") return void res.writeHead(404).end("Not found")
  res.end("Done. Return to the terminal.")
  answer(url.searchParams)
})
server.listen(port, "127.0.0.1")

const authorize = new URL(meta.authorization_endpoint!)
authorize.search = new URLSearchParams({
  response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "openid profile email offline_access",
  state, code_challenge: challenge, code_challenge_method: "S256", resource,
}).toString()
console.log(`2. Open this in Safari (then repeat the whole test in Chrome):\n\n${authorize}\n`)

const timeout = setTimeout(() => { console.log("Timed out after 5 minutes"); process.exit(1) }, 300_000)
const params = await callback
clearTimeout(timeout)
console.log("3. returned | state matches:", params.get("state") === state, "| code:", params.has("code"), "| error:", params.get("error"))

const token = async (body: Record<string, string>) => {
  const res = await fetch(meta.token_endpoint!, { method: "POST", body: new URLSearchParams({ client_id: clientId, ...body }) })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}
const first = await token({ grant_type: "authorization_code", code: params.get("code")!, code_verifier: verifier, redirect_uri: redirectUri, resource })
console.log("4. code exchange:", first.status, "| fields:", Object.keys(first.json).join(","), "| expires_in:", first.json.expires_in, "| error:", first.json.error)

async function inspect(label: string, accessToken: string) {
  try {
    const { payload } = await jwtVerify(accessToken, createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`)), { issuer, audience: resource, algorithms: ["EdDSA"] })
    console.log(`${label} verified | header:`, decodeProtectedHeader(accessToken), "| claims:", Object.keys(payload).join(","), "| aud:", payload.aud,
      "| client_id matches:", payload.client_id === clientId, "| lifetime s:", payload.exp! - payload.iat!)
  } catch (err) {
    console.log(`${label} NOT verified:`, (err as Error).name, (err as Error).message)
  }
  const me = await fetch(`${origin}/v1/me`, { headers: { authorization: `Bearer ${accessToken}` } })
  console.log(`${label} GET /v1/me:`, me.status)
}
await inspect("5.", first.json.access_token)

const refresh = (value: string) => token({ grant_type: "refresh_token", refresh_token: value })
const second = await refresh(first.json.refresh_token)
console.log("6. refresh without resource:", second.status, "| rotated:", second.json.refresh_token !== first.json.refresh_token, "| error:", second.json.error)
await inspect("6.", second.json.access_token)
const again = await refresh(first.json.refresh_token)
console.log("7. old refresh token at once:", again.status, "| same answer:", again.json.refresh_token === second.json.refresh_token)
console.log("8. waiting 40 s, past the reuse window…")
await new Promise((r) => setTimeout(r, 40_000))
console.log("8. old refresh token after 40 s (expect refusal):", (await refresh(first.json.refresh_token)).status)
console.log("9. newest refresh token after that reuse (tells whether reuse revokes the family):", (await refresh(second.json.refresh_token)).status)
server.close()

// 10. A burst of sign-ins. Neon sees them all from the Worker; does it count them as one visitor?
const page = await fetch(`${origin}/auth/sign-in?${authorize.search.slice(1)}`)
const csrfCookie = page.headers.getSetCookie().find((c) => c.startsWith("__Host-mf_csrf="))?.split(";")[0]
if (!csrfCookie) throw new Error(`10. no sign-in page to start from: ${page.status}`)
const form = new URLSearchParams({ csrf: csrfCookie.slice(csrfCookie.indexOf("=") + 1), oauth_query: authorize.search.slice(1) }).toString()
const burst = await Promise.all(Array.from({ length: 30 }, async () => {
  const res = await fetch(`${origin}/auth/github`, { method: "POST", redirect: "manual", headers: { origin, cookie: csrfCookie, "content-type": "application/x-www-form-urlencoded" }, body: form })
  return `${res.status}${res.status === 429 ? ` retry-after ${res.headers.get("retry-after")}` : ""}`
}))
console.log("10. 30 sign-ins at once (303 is a redirect to GitHub):", Object.fromEntries([...new Set(burst)].map((s) => [s, burst.filter((b) => b === s).length])))
