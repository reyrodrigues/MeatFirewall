import { beforeAll, describe, expect, it } from "vitest"
import { LIMITS } from "../src/schema.ts"
import { push } from "../src/sync.ts"
import { fixtureChanges, harness, type Harness } from "./helpers.ts"

let h: Harness
beforeAll(async () => {
  h = await harness()
})

const [pr, fileState, brief, chat] = fixtureChanges() as [any, any, any, any]
const statuses = async (res: Response) => ((await res.json()) as { results: { status: string }[] }).results.map((r) => r.status)
const reasons = async (res: Response) => ((await res.json()) as { results: { reason?: string }[] }).results.map((r) => r.reason)
/** As pulled: the same changes, each with the version it now has. */
const pulled = (changes: object[]) => changes.map((c) => ({ ...c, seq: expect.any(Number) }))

describe("push and pull", () => {
  it("round-trips every kind and is idempotent when replayed", async () => {
    const c = await h.client("sync-1")
    expect(await statuses(await c.push(fixtureChanges()))).toEqual(["applied", "applied", "applied", "applied"])
    const first = await c.pull()
    expect(first.changes).toEqual(pulled(fixtureChanges()))
    expect(await statuses(await c.push(fixtureChanges()))).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"])
    expect(await c.pull(first.cursor)).toMatchObject({ changes: [], cursor: first.cursor, hasMore: false })
  })

  it("pages with a cursor, without gaps or repeats", async () => {
    const c = await h.client("sync-2")
    await c.push(fixtureChanges())
    const seen: unknown[] = []
    let cursor = "0"
    for (let more = true; more; ) {
      const page = await c.pull(cursor, 3)
      seen.push(...page.changes)
      cursor = page.cursor
      more = page.hasMore
    }
    expect(seen).toEqual(pulled(fixtureChanges()))
  })

  it("keeps the newest write and ignores older or tied ones", async () => {
    const c = await h.client("sync-3")
    const at = (updatedAt: number, reviewed: boolean) => ({ ...fileState, updatedAt, data: { reviewed, at: { reviewed: updatedAt } } })
    expect(await statuses(await c.push([at(2000, true)]))).toEqual(["applied"])
    expect(await statuses(await c.push([at(1000, false), at(2000, false)]))).toEqual(["stale", "stale"])
    expect((await c.pull()).changes).toEqual(pulled([at(2000, true)]))
    expect(await statuses(await c.push([at(3000, false)]))).toEqual(["applied"])
    expect((await c.pull()).changes).toEqual(pulled([at(3000, false)]))
  })

  it("treats chat as append-only", async () => {
    const c = await h.client("sync-4")
    await c.push([chat])
    const edited = { ...chat, updatedAt: 9000, data: { ...chat.data, text: "rewritten" } }
    expect(await statuses(await c.push([edited, { ...chat, updatedAt: 9000 }]))).toEqual(["stale", "unchanged"])
    expect((await c.pull()).changes).toEqual(pulled([chat]))
    expect(await statuses(await c.push([{ kind: "chatMessage", prId: chat.prId, id: "m1", updatedAt: 9000, deleted: true }]))).toEqual(["rejected"])
  })

  it("turns deletions into tombstones that older writes cannot undo", async () => {
    const c = await h.client("sync-5")
    await c.push(fixtureChanges())
    const after = (await c.pull()).cursor
    expect(await statuses(await c.push([{ kind: "pr", prId: pr.prId, updatedAt: 5000, deleted: true }]))).toEqual(["applied"])
    const page = await c.pull(after)
    expect(page.changes.map((x) => [x.kind, x.deleted, "data" in x])).toEqual([["pr", true, false], ["fileState", true, false], ["brief", true, false], ["chatMessage", true, false]])
    expect(await statuses(await c.push(fixtureChanges()))).toEqual(["stale", "stale", "stale", "stale"])
    const newChat = { ...chat, id: "m2", data: { ...chat.data, id: "m2" } }
    expect(await statuses(await c.push([newChat]))).toEqual(["stale"])
    // Deliberately adding the PR again later works.
    expect(await statuses(await c.push([{ ...pr, updatedAt: 6000 }]))).toEqual(["applied"])
  })

  it("rejects fields that must never leave the Mac", async () => {
    const c = await h.client("sync-6")
    for (const bad of [
      { ...pr, data: { ...pr.data, directory: "/Users/someone/code" } },
      { ...pr, data: { ...pr.data, autopilotPath: "src/a.ts" } },
      { ...pr, data: { ...pr.data, sessions: [] } },
      { ...fileState, data: { reviewed: true, diff: "@@ -1 +1 @@" } },
      { ...fileState, path: "/Users/someone/code/a.ts" },
      { ...fileState, path: "../../etc/passwd" },
      { ...brief, data: { ...brief.data, apiKey: "sk-test" } },
      { ...brief, path: "other.ts" },
      { ...chat, data: { ...chat.data, status: "streaming" } },
      { kind: "settings", updatedAt: 1, deleted: false, data: {} },
    ]) {
      expect(await statuses(await c.push([bad])), JSON.stringify(bad)).toEqual(["rejected"])
    }
    expect((await c.pull()).changes).toEqual([])
  })

  it("enforces size, count and clock limits", async () => {
    const c = await h.client("sync-7")
    const big = { ...brief, data: { ...brief.data, what: "x".repeat(LIMITS.itemBytes) } }
    expect(await reasons(await c.push([big]))).toEqual(["too_large"])
    expect((await c.push(Array(LIMITS.pushChanges + 1).fill(fileState))).status).toBe(400)
    expect(await reasons(await c.push([{ ...fileState, updatedAt: Date.now() + 3_600_000 }]))).toEqual(["future_date"])
    expect(await reasons(await c.push([{ ...fileState, data: { reviewed: true, at: { reviewed: Date.now() + 3_600_000 } } }]))).toEqual(["future_date"])
    const limited = await push(h.db, "sync-7", c.accountId, "0", fixtureChanges(), Date.now(), { items: 2 })
    expect(limited.map((r) => r.reason ?? r.status)).toEqual(["applied", "applied", "item_limit", "item_limit"])
  })

  it("answers 409 to an account id that is not current", async () => {
    const c = await h.client("sync-8")
    expect((await c.push([pr], crypto.randomUUID())).status).toBe(409)
  })

  it("keeps accounts.live_count and total_count accurate across inserts, deletes, revivals and purges", async () => {
    const c = await h.client("sync-counts")
    const counters = async () => {
      const [row] = await h.owner<{ live_count: number; total_count: number }>("select live_count, total_count from accounts where user_id = 'sync-counts'")
      return { live: Number(row!.live_count), total: Number(row!.total_count) }
    }
    expect(await counters()).toEqual({ live: 0, total: 0 })
    await c.push(fixtureChanges())
    expect(await counters()).toEqual({ live: 4, total: 4 })
    const after = (await c.pull()).cursor
    await c.push([{ kind: "pr", prId: pr.prId, updatedAt: 5000, deleted: true }])
    expect(await counters()).toEqual({ live: 0, total: 4 })
    // Revive PR: live increases by 1, total stays 4.
    await c.push([{ ...pr, updatedAt: 6000 }])
    expect(await counters()).toEqual({ live: 1, total: 4 })
    // Purge the 3 old child tombstones: total drops by 3, live stays 1.
    const later = Date.now() + (LIMITS.tombstoneDays + 1) * 86_400_000
    await push(h.db, "sync-counts", c.accountId, after, [{ ...pr, prId: "acme-other-2", updatedAt: 7000 }], later)
    expect(await counters()).toEqual({ live: 2, total: 2 })
  })
})

describe("one user and another, through the endpoints", () => {
  it("never mixes data even with identical keys", async () => {
    const a = await h.client("owner")
    const b = await h.client("intruder")
    await a.push(fixtureChanges())
    expect((await b.pull()).changes).toEqual([])
    // Another user's account id is useless.
    expect((await b.push([{ ...pr, updatedAt: 8000 }], a.accountId)).status).toBe(409)
    // Same keys land in the intruder's own space.
    expect(await statuses(await b.push([{ kind: "pr", prId: pr.prId, updatedAt: 8000, deleted: true }]))).toEqual(["applied"])
    await b.push([{ ...fileState, updatedAt: 9000, data: { reviewed: false } }])
    expect((await a.pull()).changes).toEqual(pulled(fixtureChanges()))
    const exported = await (await b.call("GET", "/v1/me/export")).text()
    expect(exported).not.toContain("Why this colour?")
    expect((await b.call("GET", "/v1/me")).status).toBe(200)
  })
})
