import { beforeAll, describe, expect, it } from "vitest"
import { publish } from "../src/contexts.ts"
import { LIMITS } from "../src/schema.ts"
import { harness, type Harness } from "./helpers.ts"

let h: Harness
beforeAll(async () => {
  h = await harness()
})

describe("context links", () => {
  it("opens for anyone with the token, and stores only its hash and a compressed copy", async () => {
    const c = await h.client("pub-1")
    const context = { v: 1, sessions: ["a".repeat(10_000)] }
    const link = await c.publish(context)
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const res = await h.resolve(link.token)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ context, expiresAt: link.expiresAt })
    const stored = JSON.stringify(await h.owner("select * from context_links where user_id = 'pub-1'"))
    expect(stored).not.toContain(link.token)
    const [snap] = await h.owner<{ len: number }>("select octet_length(content) as len from context_snapshots where user_id = 'pub-1'")
    expect(Number(snap!.len)).toBeLessThan(1000)
  })

  it("gives the same answer for wrong, malformed, revoked and expired tokens", async () => {
    const c = await h.client("pub-2")
    const revoked = await c.publish({ v: 1, n: 1 })
    const expired = await c.publish({ v: 1, n: 2 })
    expect((await c.call("DELETE", `/v1/contexts/${revoked.id}`)).status).toBe(204)
    expect((await c.call("DELETE", `/v1/contexts/${revoked.id}`)).status).toBe(204)
    await h.owner("update context_links set expires_at = now() - interval '1 second' where id = $1", [expired.id])
    const bodies = new Set<string>()
    for (const token of [revoked.token, expired.token, "x".repeat(43), "short", ""]) {
      const res = await h.resolve(token)
      expect(res.status).toBe(404)
      bodies.add(await res.text())
    }
    expect(bodies.size).toBe(1)
  })

  it("deletes the stored context once its last link is revoked", async () => {
    const c = await h.client("pub-3")
    const a = await c.publish({ v: 1, same: true })
    const b = await c.publish({ v: 1, same: true })
    expect((await h.counts("pub-3")).context_snapshots).toBe(1)
    await c.call("DELETE", `/v1/contexts/${a.id}`)
    expect((await h.resolve(b.token)).status).toBe(200)
    await c.call("DELETE", `/v1/contexts/${b.id}`)
    expect((await h.counts("pub-3")).context_snapshots).toBe(0)
  })

  it("cannot be revoked by another user, whether or not the id is right", async () => {
    const a = await h.client("pub-4")
    const b = await h.client("pub-5")
    const link = await a.publish()
    for (const id of [link.id, crypto.randomUUID(), "1", "' or 1=1 --"]) {
      expect((await b.call("DELETE", `/v1/contexts/${encodeURIComponent(id)}`)).status).toBe(404)
    }
    expect((await h.resolve(link.token)).status).toBe(200)
    expect((await (await b.call("GET", "/v1/me/export")).text())).not.toContain("context of pub-4")
  })

  it("limits size, expiry and count", async () => {
    const c = await h.client("pub-6")
    const post = (body: object) => c.call("POST", "/v1/contexts", { accountId: c.accountId, prId: "p", context: {}, ...body })
    expect((await post({ context: { big: "x".repeat(LIMITS.contextBytes) } })).status).toBe(413)
    expect((await post({ expiresInDays: LIMITS.linkDaysMax + 1 })).status).toBe(400)
    expect((await post({ context: "text" })).status).toBe(400)
    const input = { accountId: c.accountId, prId: "p", context: { n: 1 }, expiresInDays: 1 }
    const quota = { snapshots: 1, bytes: 1e6, links: 1 }
    await publish(h.db, "pub-6", input, quota)
    await expect(publish(h.db, "pub-6", input, quota)).rejects.toMatchObject({ status: 413 })
    await expect(publish(h.db, "pub-6", { ...input, context: { n: 2 } }, quota)).rejects.toMatchObject({ status: 413 })
  })

  it("accepts a context close to 5 MB", async () => {
    const c = await h.client("pub-7")
    const link = await c.publish({ big: "y".repeat(LIMITS.contextBytes - 100) })
    expect((await h.resolve(link.token)).status).toBe(200)
  })
})
