import { createLocalJWKSet, customFetch, generateKeyPair, UnsecuredJWT } from "jose"
import { describe, expect, it } from "vitest"
import { remoteKeys, tokenVerifier } from "../src/auth.ts"
import { config, harness, rules, sign, signer } from "./helpers.ts"

describe("access tokens", async () => {
  const good = await signer()
  const verify = tokenVerifier(rules, createLocalJWKSet({ keys: [good.jwk] }))
  const now = Math.floor(Date.now() / 1000)

  it("accepts a proper token", async () => {
    await expect(verify(await sign(good.privateKey, "u1"))).resolves.toEqual({ userId: "u1" })
  })

  it.each([
    ["expired", { exp: now - 120 }],
    ["another branch's issuer", { iss: "https://auth.test/other/auth" }],
    ["another resource", { aud: "https://elsewhere.test" }],
    ["a session JWT's origin audience", { iss: "https://auth.test", aud: "https://auth.test" }],
    ["another client", { client: "someone-else" }],
    ["an unknown key id", { kid: "nope" }],
  ])("rejects %s", async (_name, options) => {
    await expect(verify(await sign(good.privateKey, "u1", options))).rejects.toMatchObject({ status: 401 })
  })

  it("rejects forged and unsigned tokens", async () => {
    const forger = await signer()
    const rsa = await generateKeyPair("RS256")
    const hmac = new TextEncoder().encode(good.jwk.x!.padEnd(64, "0"))
    const unsigned = new UnsecuredJWT({ client_id: config.clientId }).setSubject("u1").setIssuer(rules.issuer).setAudience(rules.audience).setIssuedAt().setExpirationTime("1h").encode()
    const [head, , signature] = (await sign(good.privateKey, "u1")).split(".")
    const swapped = `${head}.${(await sign(good.privateKey, "u2")).split(".")[1]}.${signature}`
    for (const token of [await sign(forger.privateKey, "u1"), await sign(rsa.privateKey, "u1", { alg: "RS256" }), await sign(hmac, "u1", { alg: "HS256" }), unsigned, swapped, "a.b.c", "", await sign(good.privateKey, "")]) {
      await expect(verify(token)).rejects.toMatchObject({ status: 401 })
    }
  })

  it("picks up a rotated key from the key set", async () => {
    const next = await signer("k2")
    let keys = [good.jwk]
    const urls: string[] = []
    const rotating = tokenVerifier(rules, remoteKeys(rules.issuer, {
      cooldownDuration: 0,
      [customFetch]: async (url: string) => (urls.push(url), Response.json({ keys })),
    }))
    await rotating(await sign(good.privateKey, "u1"))
    keys = [next.jwk]
    await expect(rotating(await sign(next.privateKey, "u1", { kid: "k2" }))).resolves.toEqual({ userId: "u1" })
    await expect(rotating(await sign(good.privateKey, "u1"))).rejects.toMatchObject({ status: 401 })
    expect(urls[0]).toBe(`${config.authBaseUrl}/.well-known/jwks.json`)
  })

  it("reports an unreachable key set as unavailable, not as a bad token", async () => {
    const down = tokenVerifier(rules, remoteKeys(rules.issuer, { [customFetch]: async () => new Response("no", { status: 500 }) }))
    await expect(down(await sign(good.privateKey, "u1"))).rejects.toMatchObject({ status: 503 })
  })

  it("guards every /v1 route except link resolution", async () => {
    const h = await harness()
    const expired = await sign(h.key.privateKey, "u1", { exp: now - 120 })
    const routes = [["GET", "/v1/me"], ["DELETE", "/v1/me"], ["GET", "/v1/me/export"], ["POST", "/v1/sync/push"], ["GET", "/v1/sync/pull"], ["POST", "/v1/contexts"], ["DELETE", `/v1/contexts/${crypto.randomUUID()}`]] as const
    for (const [method, path] of routes) {
      for (const authorization of [undefined, "Bearer nonsense", `Bearer ${expired}`]) {
        const res = await h.app.request(`https://cloud.test${path}`, { method, headers: authorization ? { authorization } : {} })
        expect(res.status, `${method} ${path}`).toBe(401)
      }
    }
    expect((await h.owner("select * from accounts")).length).toBe(0)
  })
})
