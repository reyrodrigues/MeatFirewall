import { beforeAll, describe, expect, it } from "vitest"
import { readBody } from "../src/body.ts"
import { loadConfig } from "../src/config.ts"
import { memoryLimiter } from "../src/ratelimit.ts"
import { LIMITS } from "../src/schema.ts"
import { fixtureChanges, harness, type Harness } from "./helpers.ts"

let h: Harness
beforeAll(async () => {
  h = await harness()
})

describe("bodies", () => {
  it("stops reading a stream as soon as it passes the limit", async () => {
    let pulled = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => { pulled++; c.enqueue(new Uint8Array(1024)) },
      cancel: () => { cancelled = true },
    })
    const req = new Request("https://cloud.test/", { method: "POST", body, duplex: "half" } as RequestInit)
    await expect(readBody(req, 10_000)).rejects.toMatchObject({ status: 413 })
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThan(20)
  })

  it("applies the limit to the push route and wants JSON", async () => {
    const c = await h.client("http-1")
    expect((await c.call("POST", "/v1/sync/push", "x".repeat(LIMITS.pushBytes + 1))).status).toBe(413)
    expect((await c.call("POST", "/v1/sync/push", "{", {})).status).toBe(400)
    expect((await c.call("POST", "/v1/sync/push", "{}", { "content-type": "text/plain" })).status).toBe(415)
  })
})

describe("responses", () => {
  it("use one error shape, with field names but no values", async () => {
    const c = await h.client("http-2")
    const res = await c.push([{ ...fixtureChanges()[0], data: { secret: "very-private-value" } }])
    const rejected = await res.text()
    expect(JSON.parse(rejected)).toMatchObject({ results: [{ status: "rejected", reason: "invalid", fields: expect.arrayContaining(["data.url"]) }] })
    const text = await (await c.call("POST", "/v1/sync/push", { secret: "very-private-value" })).text()
    expect(JSON.parse(text)).toMatchObject({ error: { code: "invalid_input", message: expect.any(String) } })
    expect(rejected + text).not.toContain("very-private-value")
    expect(await (await h.app.request("https://cloud.test/nope")).json()).toMatchObject({ error: { code: "not_found" } })
  })

  it("send security headers and no CORS", async () => {
    const res = await h.app.request("https://cloud.test/v1/me", { method: "OPTIONS", headers: { origin: "https://evil.test", "access-control-request-method": "GET" } })
    expect([...res.headers.keys()].filter((k) => k.startsWith("access-control"))).toEqual([])
    expect(res.headers.get("strict-transport-security")).toBeTruthy()
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
  })

  it("hide internal errors", async () => {
    const broken = await harness({ db: { tx: async () => { throw Object.assign(new Error("password authentication failed for secret-user"), { code: "28P01" }) } } })
    const res = await broken.app.request("https://cloud.test/v1/contexts/resolve", { headers: { "x-meatfirewall-link": "a".repeat(43) } })
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain("secret-user")
    expect(broken.logs.at(-1)).toMatchObject({ status: 500, error: "Error:28P01" })
    expect(JSON.stringify(broken.logs)).not.toContain("secret-user")
  })
})

describe("logs", () => {
  it("hold no tokens, link secrets, ids or content", async () => {
    const c = await h.client("log-user-id")
    h.logs.length = 0
    await c.push(fixtureChanges())
    const link = await c.publish({ prompt: "private prompt text" })
    await h.resolve(link.token)
    await c.call("DELETE", `/v1/contexts/${link.id}`)
    await h.app.request(`https://cloud.test/v1/contexts/${link.token}?t=${link.token}`)
    const all = JSON.stringify(h.logs)
    expect(h.logs.length).toBe(5)
    for (const secret of [c.token, link.token, link.id, "private prompt text", "Why this colour", "log-user-id", c.accountId]) expect(all).not.toContain(secret)
    expect(all).toContain("/v1/contexts/:id")
  })
})

describe("rate limits", () => {
  it("apply per address before sign-in and per user after", async () => {
    const limited = await harness({ ipLimit: memoryLimiter(3), userLimit: memoryLimiter(1) })
    const from = (ip: string) => limited.app.request("https://cloud.test/v1/contexts/resolve", { headers: { "cf-connecting-ip": ip, "x-meatfirewall-link": "a".repeat(43) } })
    for (let i = 0; i < 3; i++) expect((await from("1.1.1.1")).status).toBe(404)
    expect((await from("1.1.1.1")).status).toBe(429)
    expect((await from("2.2.2.2")).status).toBe(404)
    const c = await limited.client("rl") // uses the one allowed user request
    expect((await c.call("GET", "/v1/me", undefined, { "cf-connecting-ip": "3.3.3.3" })).status).toBe(429)
  })
})

describe("configuration", () => {
  const env = {
    PUBLIC_ORIGIN: "https://cloud.test", NEON_AUTH_BASE_URL: "https://auth.test/db/auth", API_RESOURCE: "https://cloud.test/v1",
    OAUTH_CLIENT_ID: "id", OAUTH_REDIRECT_URIS: "http://127.0.0.1:47831/callback, http://127.0.0.1:47832/callback",
  }
  it("loads, and fails closed naming variables but not values", () => {
    expect(loadConfig(env).redirectUris).toHaveLength(2)
    for (const bad of [{ PUBLIC_ORIGIN: "http://cloud.test" }, { OAUTH_REDIRECT_URIS: "https://evil.test/cb" }, { NEON_AUTH_BASE_URL: undefined }]) {
      expect(() => loadConfig({ ...env, ...bad })).toThrow(new RegExp(Object.keys(bad)[0]!))
    }
    expect(() => loadConfig({ ...env, PUBLIC_ORIGIN: "http://secret-host" })).not.toThrow(/secret-host/)
  })
})
