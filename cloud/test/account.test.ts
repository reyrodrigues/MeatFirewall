import { beforeAll, describe, expect, it } from "vitest"
import { fixtureChanges, harness, TABLES, type Harness } from "./helpers.ts"

let h: Harness
beforeAll(async () => {
  h = await harness()
})

const lines = async (res: Response) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>)

describe("account", () => {
  it("exports everything it holds and ends with an end marker", async () => {
    const c = await h.client("exp-1")
    await c.push(fixtureChanges())
    await c.publish({ v: 1, hello: "there" })
    const res = await c.call("GET", "/v1/me/export")
    expect(res.headers.get("content-type")).toContain("ndjson")
    const out = await lines(res)
    expect(out.map((l) => l.type)).toEqual(["account", "change", "change", "change", "change", "snapshot", "link", "end"])
    expect(out[5]!.context).toEqual({ v: 1, hello: "there" })
    expect(JSON.stringify(out)).not.toContain("token_hash")
  })

  it("batches snapshot export across multiple pages without losing or duplicating snapshots", async () => {
    const c = await h.client("exp-batch")
    for (let i = 0; i < 7; i++) await c.publish({ v: 1, index: i })
    const res = await c.call("GET", "/v1/me/export")
    const out = await lines(res)
    const snaps = out.filter((l) => l.type === "snapshot")
    expect(snaps).toHaveLength(7)
    expect(snaps.map((s) => s.context.index).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(out[out.length - 1]).toEqual({ type: "end" })
  })

  it("deletion leaves zero rows, kills links and spares everyone else", async () => {
    const a = await h.client("del-1")
    const b = await h.client("del-2")
    await a.push(fixtureChanges())
    await b.push(fixtureChanges())
    const link = await a.publish()
    const revoked = await a.publish({ other: 1 })
    await a.call("DELETE", `/v1/contexts/${revoked.id}`)
    await b.publish()
    const others = await h.counts("del-2")
    expect(Object.values(await h.counts("del-1")).every((n) => n > 0)).toBe(true)

    expect((await a.call("DELETE", "/v1/me")).status).toBe(204)
    expect(await h.counts("del-1")).toEqual(Object.fromEntries(TABLES.map((t) => [t, 0])))
    expect((await h.resolve(link.token)).status).toBe(404)
    expect(await h.counts("del-2")).toEqual(others)
    expect(Object.values(others).every((n) => n > 0)).toBe(true)

    // A token that is still valid, or another device, cannot quietly bring the data back.
    expect((await a.push(fixtureChanges())).status).toBe(409)
    expect((await a.call("GET", `/v1/sync/pull?accountId=${a.accountId}`)).status).toBe(409)
    expect((await a.call("POST", "/v1/contexts", { accountId: a.accountId, prId: "p", context: {} })).status).toBe(409)
    expect((await h.counts("del-1")).accounts).toBe(0)

    // Signing in again starts a new, empty account; the old id still does not work.
    const fresh = await a.account()
    expect(fresh).not.toBe(a.accountId)
    expect((await a.push(fixtureChanges())).status).toBe(409)
    expect((await a.push(fixtureChanges(), fresh)).status).toBe(200)
  })
})
