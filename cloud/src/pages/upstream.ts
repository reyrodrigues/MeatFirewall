/**
 * The only module that talks to the Neon Auth server for the browser. The pages call it server
 * side and relay its cookies onto this origin, so they are first-party and survive browsers that
 * block third-party cookies. This mirrors the proxy in @neon/auth/next (0.9.0); Neon's OAuth
 * server is in beta, so keep every assumption about it here.
 */
const PREFIX = "__Secure-neon-auth"

/** Only Neon Auth's own cookies are ever forwarded. */
export const authCookies = (header: string): string =>
  header.split(";").map((p) => p.trim()).filter((p) => p.startsWith(PREFIX) && p.includes("=")).join("; ")

/** Re-issues an upstream cookie for this origin: same name, value and lifetime, strict flags. */
export function relayCookie(setCookie: string): string | undefined {
  const [pair = "", ...attributes] = setCookie.split(";").map((p) => p.trim())
  if (!pair.startsWith(PREFIX) || !pair.includes("=")) return
  const lifetime = attributes.filter((a) => /^(max-age=-?\d+$|expires=)/i.test(a))
  return [pair, "Path=/", "HttpOnly", "Secure", "SameSite=Lax", ...lifetime].join("; ")
}

/** Neon Auth refused for now. It may see every sign-in as coming from this Worker. */
export class AuthBusy extends Error {
  constructor(readonly retryAfter: number) {
    super("Auth server rate limit")
  }
}
/** Seconds from Retry-After, or Better Auth's X-Retry-After; a minute if neither says. */
const retryAfter = (h: Headers) => {
  const value = h.get("retry-after") ?? h.get("x-retry-after") ?? ""
  return /^\d{1,5}$/.test(value) ? Number(value) : 60
}

export interface Upstream {
  status: number
  body: Record<string, unknown>
  /** Where the auth server wants the browser to go next. */
  url?: string
  /** Set-Cookie values ready to send to the browser. */
  cookies: string[]
}

export async function callAuth(
  opts: { fetch: typeof fetch; base: string; origin: string; cookieHeader: string; userAgent?: string },
  method: "GET" | "POST", path: string, body?: Record<string, unknown>,
): Promise<Upstream> {
  const headers: Record<string, string> = {
    accept: "application/json",
    origin: opts.origin,
    cookie: authCookies(opts.cookieHeader),
    "x-neon-auth-middleware": "true",
  }
  if (opts.userAgent) headers["user-agent"] = opts.userAgent
  if (body) headers["content-type"] = "application/json"
  const res = await opts.fetch(`${opts.base}/${path}`, { method, headers, redirect: "manual", ...(body && { body: JSON.stringify(body) }) })
  if (res.status === 429) throw new AuthBusy(retryAfter(res.headers))
  const json: unknown = await res.json().catch(() => null)
  const data = json && typeof json === "object" ? (json as Record<string, unknown>) : {}
  const location = res.headers.get("location") ?? data.url ?? data.redirectURI
  return {
    status: res.status,
    body: data,
    ...(typeof location === "string" && { url: location }),
    cookies: res.headers.getSetCookie().map(relayCookie).filter((c) => c !== undefined),
  }
}
