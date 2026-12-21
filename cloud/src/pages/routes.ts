/**
 * The sign-in and consent pages Neon's OAuth server sends the browser to. Configure them there
 * as <origin>/auth/sign-in and <origin>/auth/consent.
 *
 * Plain forms, no scripts. Every POST needs our Origin and a double-submit token; framing is
 * refused; redirects only go to places that are on a fixed list.
 */
import { Hono, type Context } from "hono"
import { getCookie, setCookie, deleteCookie } from "hono/cookie"
import type { Deps, Env } from "../app.ts"
import { readBody } from "../body.ts"
import { newToken } from "../contexts.ts"
import { HttpError } from "../errors.ts"
import { errorKind } from "../logger.ts"
import { html, page, STYLE, type Html } from "./html.ts"
import { AuthBusy, callAuth } from "./upstream.ts"

const SCOPES: Record<string, string> = {
  openid: "Confirm who you are",
  profile: "See your name and picture",
  email: "See your email address",
  offline_access: "Stay signed in on this Mac",
}
const MAX_QUERY = 3000

interface AuthRequest { query: string; redirectUri: string; scopes: string[] }

export function pageRoutes(deps: Deps) {
  const { config } = deps
  const app = new Hono<Env>()
  const authOrigin = new URL(config.authBaseUrl).origin

  /**
   * The authorization request as Neon passed it to us. Neon checks its signature; we check
   * that it is for our desktop client, so no other client can use these pages.
   */
  function authRequest(query: string): AuthRequest | undefined {
    if (query.length > MAX_QUERY) return
    const p = new URLSearchParams(query)
    const one = (name: string) => (p.getAll(name).length === 1 ? p.get(name)! : undefined)
    const redirectUri = one("redirect_uri")
    const scopes = (one("scope") ?? "").split(" ").filter(Boolean)
    if (
      one("client_id") !== config.clientId || one("response_type") !== "code" ||
      !redirectUri || !config.redirectUris.includes(redirectUri) ||
      one("code_challenge_method") !== "S256" || !one("code_challenge") || !one("state") ||
      one("resource") !== config.apiResource ||
      !scopes.length || !scopes.every((s) => Object.hasOwn(SCOPES, s))
    ) return
    return { query, redirectUri, scopes }
  }

  function render(c: Context, title: string, body: Html, req?: AuthRequest, status: 200 | 400 | 403 | 429 | 500 = 200) {
    // form-action also covers where a submitted form is redirected to.
    const targets = ["'self'", "https://github.com", authOrigin, ...(req ? [new URL(req.redirectUri).origin] : [])]
    c.header("content-security-policy", `default-src 'none'; style-src 'self'; form-action ${targets.join(" ")}; frame-ancestors 'none'; base-uri 'none'`)
    // "no-referrer" would make browsers send "Origin: null" with our own forms.
    c.header("referrer-policy", "same-origin")
    return c.html(page(title, body), status)
  }
  const problem = (c: Context, message: string, status: 400 | 403 | 429 | 500 = 400) =>
    render(c, "Sign-in stopped", html`<p>${message}</p><p class="muted">Close this window and start sign-in again from MeatFirewall.</p>`, undefined, status)

  app.onError((err, c) => {
    if (err instanceof AuthBusy) {
      c.header("retry-after", String(err.retryAfter))
      return problem(c, `Too many sign-ins at once. Wait ${err.retryAfter} seconds.`, 429)
    }
    deps.log({ method: c.req.method, route: "/auth", status: 500, ms: 0, error: errorKind(err) })
    if (err instanceof HttpError && err.status === 413) return problem(c, "That request was too large.")
    return problem(c, "The sign-in service could not be reached.", 500)
  })

  function csrfToken(c: Context): string {
    let token = getCookie(c, "__Host-mf_csrf")
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      token = newToken()
      setCookie(c, "__Host-mf_csrf", token, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 3600 })
    }
    return token
  }

  async function form(c: Context): Promise<{ fields: URLSearchParams; req: AuthRequest } | undefined> {
    if (c.req.header("origin") !== config.publicOrigin) return
    if (!(c.req.header("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return
    const fields = new URLSearchParams(new TextDecoder().decode(await readBody(c.req.raw, 16 * 1024)))
    const cookie = getCookie(c, "__Host-mf_csrf")
    if (!cookie || fields.get("csrf") !== cookie) return
    const req = authRequest(fields.get("oauth_query") ?? "")
    return req && { fields, req }
  }
  const hidden = (csrf: string, req: AuthRequest) =>
    html`<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="oauth_query" value="${req.query}">`

  const auth = (c: Context, method: "GET" | "POST", path: string, body?: Record<string, unknown>) => {
    const userAgent = c.req.header("user-agent")
    return callAuth({ fetch: deps.fetch, base: config.authBaseUrl, origin: config.publicOrigin, cookieHeader: c.req.header("cookie") ?? "", ...(userAgent && { userAgent }) }, method, path, body)
  }
  const relay = (c: Context, cookies: string[]) => {
    for (const cookie of cookies) c.header("set-cookie", cookie, { append: true })
  }

  async function sessionUser(c: Context): Promise<string | undefined> {
    if (!(c.req.header("cookie") ?? "").includes("__Secure-neon-auth")) return
    const res = await auth(c, "GET", "get-session")
    relay(c, res.cookies)
    const user = res.body.user as { email?: unknown; name?: unknown } | undefined
    if (res.status !== 200 || !user) return
    return typeof user.email === "string" ? user.email : typeof user.name === "string" ? user.name : "your account"
  }

  /** Sends the browser on, but only to our own pages, the auth server, or this request's loopback address. */
  function follow(c: Context, url: string | undefined, req: AuthRequest) {
    let target: URL
    try {
      target = new URL(url ?? "", config.publicOrigin)
    } catch {
      return problem(c, "The sign-in service sent an answer we could not use.")
    }
    const redirect = new URL(req.redirectUri)
    const allowed =
      (url && target.origin === redirect.origin && target.pathname === redirect.pathname) ||
      (url && target.origin === authOrigin) ||
      (url && target.origin === config.publicOrigin && ["/auth/sign-in", "/auth/consent"].includes(target.pathname))
    return allowed ? c.redirect(target.href, 303) : problem(c, "This sign-in link expired or could not be completed.")
  }

  app.get("/style.css", (c) => c.body(STYLE, 200, { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=300" }))

  app.get("/sign-in", async (c) => {
    const req = authRequest(new URL(c.req.url).search.slice(1))
    if (!req) return problem(c, "This page only works when sign-in is started from the MeatFirewall app.")
    const email = await sessionUser(c)
    const csrf = csrfToken(c)
    if (!email) {
      return render(c, "Sign in", html`<p>Sign in to sync your reviews. GitHub is used only to confirm who you are.</p>
<form method="post" action="/auth/github">${hidden(csrf, req)}<button class="primary">Continue with GitHub</button></form>`, req)
    }
    return render(c, "Sign in", html`<p>You are signed in as <strong>${email}</strong>.</p>
<form method="post" action="/auth/continue">${hidden(csrf, req)}<button class="primary">Continue</button></form>
<div class="row"><form method="post" action="/auth/sign-out">${hidden(csrf, req)}<button>Use a different account</button></form></div>`, req)
  })

  app.post("/github", async (c) => {
    const f = await form(c)
    if (!f) return problem(c, "That request could not be checked.", 403)
    const callbackURL = `${config.publicOrigin}/auth/callback`
    const res = await auth(c, "POST", "sign-in/social", { provider: "github", callbackURL, errorCallbackURL: callbackURL })
    if (!res.url?.startsWith("https://")) return problem(c, "GitHub sign-in is not available.")
    relay(c, res.cookies)
    // Keep the signed request here rather than in the callback URL, so it comes back byte for byte.
    setCookie(c, "__Host-mf_oauth", f.req.query, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 600 })
    return c.redirect(res.url, 303)
  })

  app.get("/callback", async (c) => {
    const stored = getCookie(c, "__Host-mf_oauth")
    const req = stored ? authRequest(stored) : undefined
    const verifier = c.req.query("neon_auth_session_verifier")
    if (!req || c.req.query("error") || !verifier || verifier.length > 500) return problem(c, "GitHub sign-in was not completed.")
    const res = await auth(c, "GET", `get-session?neon_auth_session_verifier=${encodeURIComponent(verifier)}`)
    if (res.status !== 200 || !res.body.user) return problem(c, "GitHub sign-in was not completed.")
    relay(c, res.cookies)
    deleteCookie(c, "__Host-mf_oauth", { path: "/", secure: true })
    return c.redirect(`/auth/sign-in?${req.query}`, 303)
  })

  app.post("/continue", async (c) => {
    const f = await form(c)
    if (!f) return problem(c, "That request could not be checked.", 403)
    const res = await auth(c, "POST", "oauth2/continue", { selected: true, oauth_query: f.req.query })
    relay(c, res.cookies)
    return follow(c, res.url, f.req)
  })

  app.post("/sign-out", async (c) => {
    const f = await form(c)
    if (!f) return problem(c, "That request could not be checked.", 403)
    relay(c, (await auth(c, "POST", "sign-out", {})).cookies)
    return c.redirect(`/auth/sign-in?${f.req.query}`, 303)
  })

  app.get("/consent", async (c) => {
    const req = authRequest(new URL(c.req.url).search.slice(1))
    if (!req) return problem(c, "This request is not from the MeatFirewall app.")
    const email = await sessionUser(c)
    if (!email) return c.redirect(`/auth/sign-in?${req.query}`, 303)
    const client = await auth(c, "GET", `oauth2/public-client?client_id=${encodeURIComponent(config.clientId)}`)
    const name = typeof client.body.client_name === "string" ? client.body.client_name : "MeatFirewall desktop app"
    const csrf = csrfToken(c)
    return render(c, "Allow access?", html`<p><strong>${name}</strong> wants to use your account, <strong>${email}</strong>.</p>
<dl>
<dt>It will be able to</dt>${req.scopes.map((s) => html`<dd>${SCOPES[s]!}</dd>`)}
<dt>For</dt><dd>${config.apiResource}</dd>
<dt>The answer goes to</dt><dd>${new URL(req.redirectUri).host}</dd>
</dl>
<p class="warn">That address is on this computer. Allow only if you just started sign-in from MeatFirewall.</p>
<p class="muted">Synced reviews are encrypted in transit and at rest, but the service can technically read them. They are not end-to-end encrypted.</p>
<div class="row">
<form method="post" action="/auth/consent">${hidden(csrf, req)}<input type="hidden" name="decision" value="deny"><button>Deny</button></form>
<form method="post" action="/auth/consent">${hidden(csrf, req)}<input type="hidden" name="decision" value="allow"><button class="primary">Allow</button></form>
</div>`, req)
  })

  app.post("/consent", async (c) => {
    const f = await form(c)
    const decision = f?.fields.get("decision")
    if (!f || (decision !== "allow" && decision !== "deny")) return problem(c, "That request could not be checked.", 403)
    const res = await auth(c, "POST", "oauth2/consent", { accept: decision === "allow", oauth_query: f.req.query })
    relay(c, res.cookies)
    return follow(c, res.url, f.req)
  })

  return app
}
