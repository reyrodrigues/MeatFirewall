/** The sign-in and consent pages, against a stand-in for Neon Auth built from its documentation. */
import { beforeAll, describe, expect, it } from "vitest"
import { config, harness, type Harness } from "./helpers.ts"

const ORIGIN = config.publicOrigin
const BASE = config.authBaseUrl
const redirectUri = config.redirectUris[0]!
const query = new URLSearchParams({
  client_id: config.clientId, response_type: "code", redirect_uri: redirectUri, scope: "openid offline_access",
  state: "st", code_challenge: "cc", code_challenge_method: "S256", resource: config.apiResource, exp: "1", sig: "a+b/c=",
}).toString()

const calls: { url: string; init: RequestInit }[] = []
let answers: Record<string, () => Response>
const upstream: typeof fetch = async (input, init) => {
  calls.push({ url: String(input), init: init! })
  const path = String(input).slice(BASE.length + 1).split("?")[0]!
  return answers[path]?.() ?? new Response("{}", { status: 404 })
}
const session = () => Response.json({ user: { email: `eve"><script>alert(1)</script>@x.test` } })

let h: Harness
beforeAll(async () => {
  h = await harness({ fetch: upstream })
})
const reset = (extra: Record<string, () => Response> = {}) => {
  calls.length = 0
  answers = {
    "get-session": session,
    "oauth2/public-client": () => Response.json({ client_id: config.clientId, client_name: "<b>Meat</b>" }),
    "oauth2/consent": () => Response.json({ redirect: true, url: `${redirectUri}?code=abc&state=st` }),
    ...extra,
  }
}

const get = (path: string, cookie = "__Secure-neon-auth.session_token=s1; other=private") =>
  h.app.request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} })
const CSRF = "c".repeat(43)
const post = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  h.app.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", cookie: `__Host-mf_csrf=${CSRF}; __Secure-neon-auth.session_token=s1`, ...headers },
    body: new URLSearchParams({ csrf: CSRF, oauth_query: query, ...fields }).toString(),
  })

describe("pages", () => {
  it("have a strict policy, no scripts and escaped values", async () => {
    reset()
    const res = await get(`/auth/consent?${query}`)
    expect(res.status).toBe(200)
    const csp = res.headers.get("content-security-policy")!
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'self' https://github.com https://auth.test http://127.0.0.1:47831")
    expect(csp).not.toContain("script")
    expect(res.headers.get("x-frame-options")).toBe("DENY")
    expect(res.headers.get("referrer-policy")).toBe("same-origin")
    const body = await res.text()
    expect(body).not.toContain("<script")
    expect(body).not.toContain("<b>")
    expect(body).toContain("&#60;script&#62;")
    expect(body).toContain("127.0.0.1:47831")
    expect(res.headers.getSetCookie().join()).toMatch(/__Host-mf_csrf=.*HttpOnly.*Secure.*SameSite=Lax/)
    // Only Neon's cookies go upstream.
    expect((calls[0]!.init.headers as Record<string, string>).cookie).toBe("__Secure-neon-auth.session_token=s1")
  })

  it("serve the stylesheet", async () => {
    const res = await get("/auth/style.css")
    expect(res.headers.get("content-type")).toContain("text/css")
  })

  it.each([
    ["no request", ""],
    ["another client", query.replace(config.clientId, "evil")],
    ["a redirect that is not ours", query.replace("47831", "9999")],
    ["no PKCE", query.replace("S256", "plain")],
    ["no resource", query.replace(/&resource=[^&]*/, "")],
    ["an unknown scope", query.replace("openid", "admin")],
    ["a repeated parameter", `${query}&redirect_uri=https%3A%2F%2Fevil.test`],
  ])("refuse %s", async (_n, q) => {
    reset()
    for (const path of ["/auth/sign-in", "/auth/consent"]) {
      const res = await get(`${path}?${q}`)
      expect(res.status).toBe(400)
      expect(await res.text()).not.toContain("<form")
    }
    expect(calls).toEqual([])
  })

  it("offer GitHub when signed out, and send signed-out consent there", async () => {
    reset()
    expect(await (await get(`/auth/sign-in?${query}`, "")).text()).toContain('action="/auth/github"')
    const res = await get(`/auth/consent?${query}`, "")
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe(`/auth/sign-in?${query}`)
  })

  it("run the GitHub round trip, keeping the request byte for byte", async () => {
    reset({
      "sign-in/social": () => new Response(JSON.stringify({ url: "https://github.com/login/oauth/authorize?x=1", redirect: true }), { headers: { "set-cookie": "__Secure-neon-auth.session_challenge=ch; Domain=auth.test; SameSite=None; Partitioned; Max-Age=600" } }),
    })
    const start = await post("/auth/github")
    expect(start.status).toBe(303)
    expect(start.headers.get("location")).toBe("https://github.com/login/oauth/authorize?x=1")
    const cookies = start.headers.getSetCookie()
    expect(cookies).toContain("__Secure-neon-auth.session_challenge=ch; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600")
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ provider: "github", callbackURL: `${ORIGIN}/auth/callback`, errorCallbackURL: `${ORIGIN}/auth/callback` })
    expect((calls[0]!.init.headers as Record<string, string>).origin).toBe(ORIGIN)

    const stored = cookies.find((c) => c.startsWith("__Host-mf_oauth="))!.split(";")[0]!
    reset()
    const back = await get("/auth/callback?neon_auth_session_verifier=v%201", `__Secure-neon-auth.session_challenge=ch; ${stored}`)
    expect(back.status).toBe(303)
    expect(back.headers.get("location")).toBe(`/auth/sign-in?${query}`)
    expect(calls[0]!.url).toBe(`${BASE}/get-session?neon_auth_session_verifier=v%201`)
  })

  it("continue and consent only to allowed places", async () => {
    reset({ "oauth2/continue": () => new Response(null, { status: 302, headers: { location: `${ORIGIN}/auth/consent?${query}` } }) })
    expect((await post("/auth/continue")).headers.get("location")).toBe(`${ORIGIN}/auth/consent?${query}`)

    reset()
    const allow = await post("/auth/consent", { decision: "allow" })
    expect(allow.status).toBe(303)
    expect(allow.headers.get("location")).toBe(`${redirectUri}?code=abc&state=st`)
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ accept: true, oauth_query: query })
    reset()
    await post("/auth/consent", { decision: "deny" })
    expect(JSON.parse(calls[0]!.init.body as string).accept).toBe(false)

    for (const url of ["https://evil.test/", "http://127.0.0.1:47831/other", "http://127.0.0.1:9999/callback", "javascript:alert(1)"]) {
      reset({ "oauth2/consent": () => Response.json({ url }) })
      const res = await post("/auth/consent", { decision: "allow" })
      expect(res.status, url).toBe(400)
      expect(res.headers.get("location")).toBeNull()
    }
  })

  it("refuse cross-site and forged posts without calling Neon", async () => {
    reset()
    for (const path of ["/auth/github", "/auth/continue", "/auth/consent", "/auth/sign-out"]) {
      for (const res of [
        await post(path, { decision: "allow" }, { origin: "https://evil.test" }),
        await post(path, { decision: "allow" }, { origin: "null" }),
        await post(path, { decision: "allow", csrf: "d".repeat(43) }),
        await post(path, { decision: "allow" }, { cookie: "" }),
        await post(path, { decision: "allow", oauth_query: query.replace("47831", "9999") }),
      ]) expect(res.status, path).toBe(403)
    }
    expect((await post("/auth/consent", { decision: "allow", pad: "x".repeat(20_000) })).status).toBe(400)
    expect(calls).toEqual([])
  })

  it.each([
    ["x-retry-after", "7", "7"],
    ["retry-after", "120", "120"],
    ["x-other", "1", "60"],
    ["retry-after", "Wed, 21 Oct 2026 07:28:00 GMT", "60"],
  ])("say so when Neon is rate limiting (%s: %s)", async (name, value, expected) => {
    const limited = () => new Response("{}", { status: 429, headers: { [name]: value } })
    reset({ "get-session": limited, "sign-in/social": limited, "oauth2/consent": limited, "oauth2/continue": limited, "sign-out": limited })
    for (const res of [await get(`/auth/sign-in?${query}`), await post("/auth/github"), await post("/auth/continue"), await post("/auth/consent", { decision: "allow" }), await post("/auth/sign-out")]) {
      expect(res.status).toBe(429)
      expect(res.headers.get("retry-after")).toBe(expected)
      const body = await res.text()
      expect(body).toContain("Too many sign-ins")
      expect(body).not.toContain("GitHub sign-in is not available")
    }
  })
})
