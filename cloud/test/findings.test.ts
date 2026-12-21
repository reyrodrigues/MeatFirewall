/** One group per reviewed defect; the numbers match docs/reports/6A.md. */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { beforeAll, describe, expect, it } from "vitest"
import type { Query } from "../src/db.ts"
import { LIMITS } from "../src/schema.ts"
import { pull, push } from "../src/sync.ts"
import { fixtureChanges, harness, TABLES, type Harness } from "./helpers.ts"

let h: Harness
beforeAll(async () => {
  h = await harness()
})

const [pr, fileState, brief, chat] = fixtureChanges() as [any, any, any, any]
const results = async (res: Response) => ((await res.json()) as { results: { status: string; reason?: string; seq?: number }[] }).results
const statuses = async (res: Response) => (await results(res)).map((r) => r.status)
const file = (updatedAt: number, data: object, extra: object = {}) => ({ ...fileState, updatedAt, data, ...extra })
const prAt = (updatedAt: number, data: object = {}, extra: object = {}) => ({ ...pr, updatedAt, data: { ...pr.data, ...data }, ...extra })
const gonePr = (updatedAt: number, prId = pr.prId) => ({ kind: "pr", prId, updatedAt, deleted: true })
const newChat = (id: string, text = "hello") => ({ ...chat, id, data: { ...chat.data, id, text } })
const verdict = { verdict: "changes", note: "BUG HERE", at: 2000, diffHash: "h" }

describe("1. fields merge by their own timestamps", () => {
  it("keeps a verdict when a Mac that never pulled it sends newer progress", async () => {
    const c = await h.client("f1-a")
    await c.push([file(2000, { reviewed: true, verdict, at: { reviewed: 2000, verdict: 2000 } })])
    // The second Mac has no verdict at all, so it sends no verdict stamp.
    expect(await statuses(await c.push([file(3000, { reviewed: false, progress: { reviewed: [0], total: 3 }, at: { reviewed: 3000, progress: 3000 } })]))).toEqual(["applied"])
    expect((await c.pull()).changes[0]).toMatchObject({ updatedAt: 3000, data: { reviewed: false, verdict, progress: { reviewed: [0], total: 3 }, at: { reviewed: 3000, verdict: 2000, progress: 3000 } } })
  })

  it("applies a newer field from a change that is otherwise older, and clears on a stamp without a value", async () => {
    const c = await h.client("f1-b")
    await c.push([file(5000, { reviewed: true, at: { reviewed: 5000 } })])
    expect(await statuses(await c.push([file(3000, { reviewed: false, verdict, at: { reviewed: 3000, verdict: 3000 } })]))).toEqual(["applied"])
    expect((await c.pull()).changes[0]!.data).toMatchObject({ reviewed: true, verdict })
    await c.push([file(6000, { at: { verdict: 6000 } })])
    expect((await c.pull()).changes[0]!.data).toEqual({ reviewed: true, at: { reviewed: 5000, verdict: 6000 } })
    expect(await statuses(await c.push([file(4000, { verdict, at: { verdict: 4000 } })]))).toEqual(["stale"])
  })

  it("keeps the PR's context comment and submitted review apart", async () => {
    const c = await h.client("f1-c")
    const contextComment = { id: 9, url: "https://github.com/x", at: 1, resolved: false }
    const submittedReview = { event: "APPROVE", at: 3 }
    await c.push([prAt(1000, { contextComment, at: { contextComment: 1000 } })])
    await c.push([prAt(3000, { submittedReview, branch: "new", at: { submittedReview: 3000 } })])
    expect((await c.pull()).changes[0]).toMatchObject({ updatedAt: 3000, data: { branch: "new", contextComment, submittedReview, at: { contextComment: 1000, submittedReview: 3000 } } })
    // An older record with a newer comment: only the comment moves.
    await c.push([prAt(2000, { contextComment: { ...contextComment, resolved: true }, at: { contextComment: 4000 } })])
    expect((await c.pull()).changes[0]).toMatchObject({ updatedAt: 3000, data: { branch: "new", contextComment: { resolved: true }, submittedReview } })
  })

  it("rejects a value without a stamp", async () => {
    const c = await h.client("f1-d")
    for (const data of [{ reviewed: true, at: {} }, { at: { reviewed: 1 } }, { verdict, at: {} }]) expect(await statuses(await c.push([file(1, data)]))).toEqual(["rejected"])
  })
})

describe("2. a bad item does not block the others", () => {
  it("rejects it with a reason and stores the rest", async () => {
    const c = await h.client("f2-a")
    const bad = [
      { ...newChat("big"), data: { ...newChat("big").data, text: "x".repeat(LIMITS.itemBytes) } },
      { ...newChat("future"), updatedAt: Date.now() + 600_000 },
      { kind: "fileState", prId: pr.prId, path: "~x", updatedAt: 1, deleted: true },
      { ...file(1, { reviewed: true, at: { reviewed: 1 } }), path: `a/${"é".repeat(998)}`, prId: "é".repeat(300) },
      null,
    ]
    const out = await results(await c.push([newChat("m1"), ...bad, newChat("m2")]))
    expect(out.map((r) => r.reason ?? r.status)).toEqual(["applied", "too_large", "future_date", "invalid", "invalid", "invalid", "applied"])
    expect((await c.pull()).changes.map((x) => x.id)).toEqual(["m1", "m2"])
  })

  it("replaces what Postgres cannot store", async () => {
    const c = await h.client("f2-b")
    const dirty = newChat("m1", "a\u0000b\ud800c 😀")
    expect(await statuses(await c.push([dirty]))).toEqual(["applied"])
    expect((await c.pull()).changes[0]!.data.text).toBe("a\ufffdb\ufffdc 😀")
    expect(await statuses(await c.push([dirty]))).toEqual(["unchanged"])
  })

  it("keeps a context byte for byte, since it is stored compressed", async () => {
    const c = await h.client("f2-c")
    const context = { note: "a\u0000b\ud800" }
    const link = await c.publish(context)
    expect(((await (await h.resolve(link.token)).json()) as { context: unknown }).context).toEqual(context)
  })
})

describe("3. links can be listed", () => {
  it("lists this user's links without tokens, so another Mac can revoke one", async () => {
    const a = await h.client("f3-a")
    const b = await h.client("f3-b")
    const kept = await a.publish({ n: 1 })
    const gone = await a.publish({ n: 2 })
    await a.call("DELETE", `/v1/contexts/${gone.id}`)
    await b.publish()
    const res = await a.call("GET", "/v1/contexts")
    expect(res.status).toBe(200)
    const text = await res.text()
    for (const secret of [kept.token, gone.token, "token", "hash"]) expect(text).not.toContain(secret)
    const { links } = JSON.parse(text) as { links: Record<string, unknown>[] }
    expect(links).toEqual([
      { id: kept.id, prId: "acme-widgets-7", createdAt: expect.any(String), expiresAt: kept.expiresAt, revokedAt: null },
      { id: gone.id, prId: "acme-widgets-7", createdAt: expect.any(String), expiresAt: gone.expiresAt, revokedAt: expect.any(String) },
    ])
    expect((await a.call("DELETE", `/v1/contexts/${links[0]!.id}`)).status).toBe(204)
  })
})

describe("4. a full batch takes a few statements", () => {
  const counting = async () => {
    let n = 0
    const base = await harness()
    const counted = await harness({ db: { tx: (fn) => base.db.tx((q) => fn(((sql: string, p?: unknown[]) => (n++, q(sql, p))) as typeof q)) } })
    return { h: counted, reset: () => (n = 0), count: () => n }
  }

  it("stays under 25 statements for 200 changes and for deleting them", async () => {
    const t = await counting()
    const c = await t.h.client("f4")
    const files = Array.from({ length: 199 }, (_, i) => ({ ...fileState, path: `f${i}` }))
    t.reset()
    expect((await c.push([pr, ...files])).status).toBe(200)
    expect(t.count()).toBeLessThan(25)
    t.reset()
    expect(await statuses(await c.push([gonePr(9000)]))).toEqual(["applied"])
    expect(t.count()).toBeLessThan(25)
  })

  it("gives the same answers and data as one change at a time, duplicates included", async () => {
    const batch = [
      pr, fileState, fileState, file(2000, { reviewed: false, at: { reviewed: 2000 } }), fileState, brief, chat, newChat("m1", "other"),
      gonePr(5000), fileState, brief, newChat("m3"), gonePr(5000), prAt(6000), file(7000, { reviewed: true, at: { reviewed: 7000 } }), brief,
      { kind: "brief", prId: pr.prId, path: brief.path, chunkKey: "", updatedAt: 8000, deleted: true }, { ...brief, updatedAt: 9000 }, gonePr(8500), newChat("m4"),
    ]
    const together = await h.client("f4-batch")
    const apart = await h.client("f4-single")
    const whole = await results(await together.push(batch))
    const single = []
    for (const change of batch) single.push(...(await results(await apart.push([change]))))
    expect(whole).toEqual(single)
    expect((await together.pull()).changes).toEqual((await apart.pull()).changes)
    const usage = async (u: string) => (await h.owner("select seq, bytes from accounts where user_id = $1", [u]))[0]
    expect(await usage("f4-batch")).toEqual(await usage("f4-single"))
  })
})

describe("5. a cursor the server cannot honour is refused", () => {
  const reset = async (res: Response) => ({ status: res.status, ...((await res.json()) as any).error.details })

  it("answers 409 to a cursor ahead of the server, and to a replaced account", async () => {
    const c = await h.client("f5")
    await c.push(fixtureChanges())
    const ahead = await c.call("GET", `/v1/sync/pull?accountId=${c.accountId}&cursor=99`)
    expect(await reset(ahead)).toEqual({ status: 409, reason: "cursor", cause: "ahead" })
    expect(await reset(await c.push([pr], c.accountId, "99"))).toEqual({ status: 409, reason: "cursor", cause: "ahead" })
    const { cursor } = await c.pull()
    await c.call("DELETE", "/v1/me")
    await c.account()
    expect(await reset(await c.call("GET", `/v1/sync/pull?accountId=${c.accountId}&cursor=${cursor}`))).toEqual({ status: 409, reason: "account" })
    expect((await c.call("GET", "/v1/sync/pull?cursor=0")).status).toBe(400)
  })
})

describe("6. synced data has a byte quota", () => {
  const bytes = async (user: string) => Number((await h.owner<{ bytes: string }>("select bytes from accounts where user_id = $1", [user]))[0]!.bytes)
  const stored = async (user: string) =>
    Number((await h.owner<{ n: string }>(
      `select coalesce(sum(size), 0) as n from (select size from prs where user_id = $1 union all select size from file_states where user_id = $1
       union all select size from briefs where user_id = $1 union all select size from chat_messages where user_id = $1) s`, [user]))[0]!.n)

  it("keeps a running total, refuses what goes over, and lets deletions through", async () => {
    const c = await h.client("f6-a")
    await c.push(fixtureChanges())
    const full = await bytes("f6-a")
    expect(full).toBeGreaterThan(500)
    expect(full).toBe(await stored("f6-a"))
    const out = await push(h.db, "f6-a", c.accountId, "0", [newChat("m9", "x".repeat(5000)), gonePr(5000)], Date.now(), { bytes: full + 100 })
    expect(out.map((r) => r.reason ?? r.status)).toEqual(["quota", "applied"])
    expect(await bytes("f6-a")).toBeLessThan(200)
    expect(await bytes("f6-a")).toBe(await stored("f6-a"))
    expect(await h.owner("select 1 from chat_messages where user_id = 'f6-a' and data is not null")).toEqual([])
  })

  it("takes its limit from configuration and reports usage", async () => {
    const small = await harness({}, { syncBytes: 10 })
    const c = await small.client("f6-b")
    const [out] = await results(await c.push([pr]))
    expect(out).toEqual({ status: "rejected", reason: "quota" })
    expect(await (await c.call("GET", "/v1/me")).json()).toMatchObject({ syncBytes: 0, syncBytesLimit: 10 })
  })

  it("purges old tombstones and resets only the Macs that may have missed them", async () => {
    const c = await h.client("f6-c")
    await c.push(fixtureChanges())
    const before = (await c.pull()).cursor
    await c.push([gonePr(5000)])
    const after = (await c.pull(before)).cursor
    const later = Date.now() + (LIMITS.tombstoneDays + 1) * 86_400_000
    await push(h.db, "f6-c", c.accountId, after, [prAt(6000, {}, { prId: "acme-other-1" })], later)
    expect((await h.counts("f6-c"))).toMatchObject({ prs: 1, file_states: 0, briefs: 0, chat_messages: 0 })
    expect(await bytes("f6-c")).toBe(await stored("f6-c"))

    const offline = await c.call("GET", `/v1/sync/pull?accountId=${c.accountId}&cursor=${before}`)
    expect(offline.status).toBe(409)
    expect(await offline.json()).toMatchObject({ error: { details: { reason: "cursor", cause: "expired" } } })
    // It cannot push the deleted records back either.
    for (const cursor of ["0", before]) expect((await c.push([fileState], c.accountId, cursor)).status).toBe(409)
    // A Mac that had seen the deletion carries on, and a full pull from the start works, page by page.
    expect((await c.call("GET", `/v1/sync/pull?accountId=${c.accountId}&cursor=${after}`)).status).toBe(200)
    let cursor = "0"
    const seen = []
    for (let more = true; more; ) {
      const page = await c.pull(cursor, 1)
      expect(page.changes).toBeDefined()
      seen.push(...page.changes)
      cursor = page.cursor
      more = page.hasMore
    }
    expect(seen.map((x) => x.prId)).toEqual(["acme-other-1"])
    expect((await c.push([fileState], c.accountId, cursor)).status).toBe(200)
  })

  it("can page a full pull across the purge point", async () => {
    const c = await h.client("f6-d")
    await c.push([newChat("a"), newChat("b"), newChat("c")])
    await h.owner("update accounts set purged_seq = 3 where user_id = 'f6-d'")
    const first = await c.pull("0", 1)
    const second = await c.pull(first.cursor, 1)
    const third = await c.pull(second.cursor, 1)
    expect([first, second, third].flatMap((p) => p.changes.map((x) => x.id))).toEqual(["a", "b", "c"])
    expect(third).toMatchObject({ cursor: "3", hasMore: false })
    await h.owner("update accounts set purged_seq = 2 where user_id = 'f6-d'")
    expect((await c.call("GET", `/v1/sync/pull?accountId=${c.accountId}&cursor=${first.cursor}`)).status).toBe(409)
  })
})

describe("7. an edit from the current version wins whatever the clock says", () => {
  it("accepts a slow clock's edit with base, and nobody's older copy overrides it", async () => {
    const c = await h.client("f7-a")
    const data = { reviewed: false, verdict: { ...verdict, note: "old" }, at: { reviewed: 100_000, verdict: 100_000 } }
    await c.push([file(100_000, data)])
    const [seen] = (await c.pull()).changes
    const edit = { reviewed: true, verdict, at: { reviewed: 50, verdict: 50 } }
    expect(await statuses(await c.push([file(50, edit)]))).toEqual(["stale"])
    const [ok] = await results(await c.push([file(50, edit, { base: seen!.seq })]))
    expect(ok).toEqual({ status: "applied", seq: expect.any(Number) })
    // The Mac that still holds the old value cannot win it back.
    expect(await statuses(await c.push([file(100_000, data)]))).toEqual(["stale"])
    expect((await c.pull()).changes[0]).toMatchObject({ seq: ok!.seq, data: { reviewed: true, verdict } })
    // Its next edit, based on what the push returned, also wins; a lost reply replays harmlessly.
    const next = file(60, { reviewed: false, at: { reviewed: 60 } }, { base: ok!.seq })
    expect(await statuses(await c.push([next, next]))).toEqual(["applied", "unchanged"])
  })

  it("works for briefs and deletions", async () => {
    const c = await h.client("f7-b")
    await c.push([{ ...brief, updatedAt: 100_000 }])
    const [a] = (await c.pull()).changes
    const [b] = await results(await c.push([{ ...brief, updatedAt: 5, base: a!.seq, data: { ...brief.data, title: "New" } }]))
    expect(b!.status).toBe("applied")
    expect(await statuses(await c.push([{ kind: "brief", prId: pr.prId, path: brief.path, chunkKey: "", updatedAt: 6, deleted: true, base: b!.seq }]))).toEqual(["applied"])
    expect(await statuses(await c.push([{ ...brief, updatedAt: 100_000 }]))).toEqual(["stale"])
  })

  it("gives no version when the stored record holds more than was sent", async () => {
    const c = await h.client("f7-c")
    await c.push([file(2000, { verdict, at: { verdict: 2000 } })])
    const [out] = await results(await c.push([file(3000, { reviewed: true, at: { reviewed: 3000 } })]))
    expect(out).toEqual({ status: "applied" })
  })
})

describe("9. expired links do not use up the quota", () => {
  it("removes them and their snapshots before counting", async () => {
    const c = await h.client("f9")
    for (let i = 0; i < LIMITS.linksPerSnapshot; i++) await c.publish({ v: 1 })
    await c.publish({ v: 2 })
    await h.owner("update context_links set expires_at = now() - interval '1 day' where user_id = 'f9'")
    const res = await c.call("POST", "/v1/contexts", { accountId: c.accountId, prId: "acme-widgets-7", context: { v: 1 } })
    expect(res.status).toBe(201)
    expect(await h.counts("f9")).toMatchObject({ context_links: 1, context_snapshots: 1 })
  })
})

describe("10. deleting a PR takes everything under it", () => {
  it("tombstones newer children and revokes the PR's links, and only that PR's", async () => {
    const c = await h.client("f10")
    await c.push([prAt(1000), file(3000, { reviewed: true, at: { reviewed: 3000 } })])
    const link = await c.publish()
    const other = (await (await c.call("POST", "/v1/contexts", { accountId: c.accountId, prId: "other", context: { n: 1 } })).json()) as { token: string }
    expect(await statuses(await c.push([gonePr(2000)]))).toEqual(["applied"])
    expect((await c.pull()).changes.map((x) => [x.kind, x.deleted])).toEqual([["pr", true], ["fileState", true]])
    expect((await h.resolve(link.token)).status).toBe(404)
    expect((await h.resolve(other.token)).status).toBe(200)
    expect((await h.counts("f10")).context_snapshots).toBe(1)
    // However new, nothing goes under a deleted PR.
    expect(await statuses(await c.push([file(Date.now(), { reviewed: true, at: { reviewed: Date.now() } }), newChat("late")]))).toEqual(["stale", "stale"])
  })
})

describe("11. a PR id cannot be taken over by another repository", () => {
  it("rejects that record and its children in the same push", async () => {
    const c = await h.client("f11")
    const first = { ...pr, prId: "a-b-c-7", data: { ...pr.data, owner: "a-b", repo: "c" } }
    const second = { ...pr, prId: "a-b-c-7", updatedAt: 2000, data: { ...pr.data, owner: "a", repo: "b-c" } }
    await c.push([first])
    const out = await results(await c.push([second, { ...fileState, prId: "a-b-c-7" }]))
    expect(out.map((r) => r.reason)).toEqual(["pr_id_taken", "pr_id_taken"])
    expect((await c.pull()).changes).toMatchObject([{ data: { owner: "a-b", repo: "c" } }])
    expect(await statuses(await c.push([{ ...first, updatedAt: 3000, data: { ...first.data, owner: "A-B" } }]))).toEqual(["applied"])
  })
})

describe("2b. an item too deeply nested to read", () => {
  it("is one rejection, not a failed push", async () => {
    const c = await h.client("f2-d")
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`
    const body = `{"accountId":"${c.accountId}","cursor":"0","changes":[${deep},${JSON.stringify(newChat("m1"))}]}`
    const res = await c.call("POST", "/v1/sync/push", body)
    expect(res.status).toBe(200)
    expect(await statuses(res)).toEqual(["rejected", "applied"])
  })
})

describe("5b. a pull cannot overlap a purge", () => {
  it("holds a share lock on the account while it reads", async () => {
    const seen: string[] = []
    const base = await harness()
    const c = await base.client("f5-lock")
    const db = { tx: <T>(fn: (q: Query) => Promise<T>) => base.db.tx((q) => fn(((sql: string, p?: unknown[]) => (seen.push(sql), q(sql, p))) as Query)) }
    await pull(db, "f5-lock", c.accountId, { seq: 0, mark: undefined }, 10)
    expect(seen.find((s) => s.includes("from accounts"))).toContain("for share")
  })
})

describe("12. after a restore", () => {
  it("the script rotates every account and drops every link, run by an owner that RLS applies to", async () => {
    const t = await harness()
    const c = await t.client("f12")
    await c.push([newChat("m1")])
    const link = await c.publish()
    await t.pglite.exec("set session authorization postgres; create role mf_owner login")
    for (const table of TABLES) await t.pglite.exec(`alter table ${table} owner to mf_owner`)
    await t.pglite.exec("set session authorization mf_owner")
    await t.pglite.exec(readFileSync(fileURLToPath(new URL("../scripts/after-restore.sql", import.meta.url)), "utf8"))
    await t.pglite.exec("set session authorization mf_app")
    expect((await t.resolve(link.token)).status).toBe(404)
    expect(await t.counts("f12")).toMatchObject({ context_links: 0, context_snapshots: 0, chat_messages: 1 })
    expect((await c.push([newChat("m2")])).status).toBe(409)
    const forced = await t.owner<{ forced: boolean }>("select bool_and(relforcerowsecurity) as forced from pg_class where relname = any($1)", [TABLES])
    expect(forced).toEqual([{ forced: true }])
  })
})

describe("second review", () => {
  it("applies every queued edit of a slow clock when times follow the README's rule", async () => {
    const c = await h.client("s2-a")
    const note = (n: string, t: number) => file(t, { verdict: { ...verdict, note: n }, at: { verdict: t } })
    await c.push([note("A", 100_000)])
    // This Mac's clock says 99,000; it has seen 100,000.
    expect(await statuses(await c.push([note("first", 100_001), note("second", 100_002)]))).toEqual(["applied", "applied"])
    expect((await c.pull()).changes[0]!.data).toMatchObject({ verdict: { note: "second" } })
  })

  it("makes room at the item limit when something is deleted, but caps tombstones", async () => {
    const c = await h.client("s2-b")
    const send = async (...changes: object[]) => (await push(h.db, "s2-b", c.accountId, "0", changes, Date.now(), { items: 3 })).map((r) => r.reason ?? r.status)
    const at = (path: string, t = 5) => file(t, { reviewed: true, at: { reviewed: t } }, { path })
    const gone = (path: string, t = 9) => ({ kind: "fileState", prId: pr.prId, path, updatedAt: t, deleted: true })
    expect(await send(prAt(1), at("a"), at("b"), at("c"))).toEqual(["applied", "applied", "applied", "item_limit"])
    expect(await send(gone("a"), at("c"), at("d"))).toEqual(["applied", "applied", "item_limit"])
    // Bringing back a deleted record needs room as well.
    expect(await send(at("a", 20))).toEqual(["item_limit"])
    expect(await send(gone("b"), at("d"), gone("c"), at("e"), gone("d"), at("f"))).toEqual(["applied", "applied", "applied", "applied", "applied", "item_limit"])
    expect(await send(gonePr(50), prAt(60, {}))).toEqual(["applied", "applied"])
    expect(await send(at("a", 70), at("b", 70), at("c", 70))).toEqual(["applied", "applied", "item_limit"])
  })

  it("stores nothing under another repository's PR, even ahead of the PR in the push", async () => {
    const c = await h.client("s2-c")
    await c.push([prAt(1, { owner: "a-b", repo: "c" })])
    const f = (path: string) => file(5, { reviewed: true, at: { reviewed: 5 } }, { path })
    const res = await results(await c.push([f("x"), prAt(2, { owner: "a", repo: "b-c" }), f("y")]))
    expect(res.map((r) => r.reason)).toEqual(["pr_id_taken", "pr_id_taken", "pr_id_taken"])
    expect((await c.pull()).changes).toHaveLength(1)
    // Once the first PR is deleted, the id is free.
    expect(await statuses(await c.push([gonePr(3), prAt(4, { owner: "a", repo: "b-c" })]))).toEqual(["applied", "applied"])
  })

  it("never stores a merged record too large to send back", async () => {
    const c = await h.client("s2-d")
    await c.push([file(10, { verdict: { ...verdict, note: "n".repeat(100_000) }, at: { verdict: 10 } })])
    const big = file(20, { progress: { reviewed: Array.from({ length: 9000 }, (_, i) => i), total: 9000 }, at: { progress: 20 } })
    expect((await results(await c.push([big]))).map((r) => r.reason)).toEqual(["too_large"])
    const { seq, ...stored } = (await c.pull()).changes[0] as any
    const again = { ...stored, base: seq, data: { ...stored.data, reviewed: true, at: { ...stored.data.at, reviewed: 30 } } }
    expect(await statuses(await c.push([again]))).toEqual(["applied"])
  })
})
