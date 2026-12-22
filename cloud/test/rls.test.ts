/** Isolation enforced by the database itself, tried with hand-written SQL that "forgets" to filter. */
import { PGlite } from "@electric-sql/pglite"
import { beforeAll, describe, expect, it } from "vitest"
import { asLinkHolder, asUser } from "../src/db.ts"
import { migrate } from "../src/migrate.ts"
import { sha256 } from "../src/contexts.ts"
import { fixtureChanges, harness, migrations, TABLES, type Harness } from "./helpers.ts"

let h: Harness
let tokenA: string
let tokenB: string
const column = (t: string) => ({ accounts: "seq", prs: "data", file_states: "data", briefs: "data", chat_messages: "data", context_snapshots: "pr_id", context_links: "expires_at" })[t]!

beforeAll(async () => {
  h = await harness()
  for (const user of ["alice", "bob"]) {
    const c = await h.client(user)
    expect((await c.push(fixtureChanges())).status).toBe(200)
    const link = await c.publish()
    if (user === "alice") tokenA = link.token
    else tokenB = link.token
  }
})

describe("migrations", () => {
  it("apply once", async () => {
    await h.pglite.exec("set session authorization postgres")
    const again = await migrate({ exec: (s) => h.pglite.exec(s), query: (s, p) => h.pglite.query(s, p) }, migrations())
    await h.pglite.exec("set session authorization mf_app")
    expect(again).toEqual([])
  })

  it("leave every table with row-level security enabled and forced", async () => {
    const rows = await h.owner<{ relname: string; on: boolean; forced: boolean }>(
      `select relname, relrowsecurity as "on", relforcerowsecurity as forced from pg_class
       where relkind = 'r' and relnamespace = 'public'::regnamespace and relname <> 'schema_migrations'`,
    )
    expect(rows.map((r) => r.relname).sort()).toEqual([...TABLES].sort())
    expect(rows.every((r) => r.on && r.forced)).toBe(true)
  })

  it("run requests as a role that is not superuser and cannot bypass RLS", async () => {
    const who = await asUser(h.db, "alice", async (q) =>
      (await q("select current_user as name, rolsuper, rolbypassrls from pg_roles where rolname = current_user")).rows[0])
    expect(who).toEqual({ name: "mf_api", rolsuper: false, rolbypassrls: false })
  })

  it("keep the schema_migrations table out of reach", async () => {
    await expect(asUser(h.db, "alice", (q) => q("select * from schema_migrations"))).rejects.toThrow(/permission denied/)
  })

  it("backfills live_count and total_count as a non-BYPASSRLS owner and leaves FORCE RLS enabled", async () => {
    const pg = new PGlite()
    const client = {
      exec: (s: string) => pg.exec(s),
      query: (s: string, p?: unknown[]) => pg.query<Record<string, unknown>>(s, p),
    }
    const all = migrations().sort((a, b) => a.name.localeCompare(b.name))
    const init = all.filter((m) => m.name === "0001_init.sql")
    const rest = all.filter((m) => m.name !== "0001_init.sql")
    expect(await migrate(client, init)).toEqual(["0001_init.sql"])

    // Seed two users with live rows and tombstones before 0002 runs.
    await pg.exec(`
      insert into accounts (user_id, seq, bytes) values ('u1', 4, 100), ('u2', 1, 20);
      insert into prs (user_id, pr_id, data, deleted, updated_at, seq, size, deleted_at)
        values ('u1', 'p1', '{"ok":true}', false, 1, 1, 20, null),
               ('u1', 'p2', null, true, 2, 2, 10, now()),
               ('u2', 'p1', '{"ok":true}', false, 1, 1, 20, null);
      insert into file_states (user_id, pr_id, path, data, deleted, updated_at, seq, size, deleted_at)
        values ('u1', 'p1', 'a.ts', '{"reviewed":true}', false, 3, 3, 40, null);
      insert into chat_messages (user_id, id, pr_id, data, deleted, updated_at, seq, size, deleted_at)
        values ('u1', 'm1', 'p1', '{"text":"hi"}', false, 4, 4, 30, null);
      create role mf_owner login;
      grant usage, create on schema public to mf_owner;
    `)
    for (const table of [...TABLES, "schema_migrations"]) await pg.exec(`alter table ${table} owner to mf_owner`)
    await pg.exec("set session authorization mf_owner")
    const who = (await pg.query<{ rolsuper: boolean; rolbypassrls: boolean }>("select rolsuper, rolbypassrls from pg_roles where rolname = current_user")).rows[0]
    expect(who).toEqual({ rolsuper: false, rolbypassrls: false })

    expect(await migrate(client, rest)).toContain("0002_account_counts.sql")

    await pg.exec("set session authorization postgres")
    const rows = (await pg.query<{ user_id: string; live_count: number; total_count: number }>(
      "select user_id, live_count, total_count from accounts order by user_id",
    )).rows
    expect(rows).toEqual([
      { user_id: "u1", live_count: 3, total_count: 4 },
      { user_id: "u2", live_count: 1, total_count: 1 },
    ])
    const forced = (await pg.query<{ forced: boolean }>(
      "select bool_and(relforcerowsecurity) as forced from pg_class where relname = any($1)",
      [TABLES],
    )).rows
    expect(forced).toEqual([{ forced: true }])
  })
})

describe.each(TABLES)("table %s", (table) => {
  it("shows a user only their own rows", async () => {
    const rows = await asUser(h.db, "alice", async (q) => (await q<{ user_id: string }>(`select user_id from ${table}`)).rows)
    expect(rows.length).toBeGreaterThan(0)
    expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set(["alice"]))
  })

  it("lets nobody update or delete another user's rows", async () => {
    const before = await h.owner(`select * from ${table} where user_id = 'bob'`)
    expect(before.length).toBeGreaterThan(0)
    await asUser(h.db, "alice", async (q) => {
      expect((await q(`update ${table} set ${column(table)} = ${column(table)} where user_id = 'bob' returning 1`)).rows).toEqual([])
      expect((await q(`delete from ${table} where user_id = 'bob' returning 1`)).rows).toEqual([])
    })
    expect(await h.owner(`select * from ${table} where user_id = 'bob'`)).toEqual(before)
  })

  it("refuses rows written in another user's name", async () => {
    const row = (await h.owner(`select * from ${table} where user_id = 'alice' limit 1`))[0]!
    const cols = Object.keys(row)
    const values = cols.map((c) => (c === "user_id" ? "bob" : c === "id" && table.startsWith("context") ? crypto.randomUUID() : c === "token_hash" ? "f".repeat(64) : c === "data" && row[c] !== null ? JSON.stringify(row[c]) : row[c]))
    await expect(
      asUser(h.db, "alice", (q) => q(`insert into ${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`, values)),
    ).rejects.toThrow(/row-level security/)
    await expect(asUser(h.db, "alice", (q) => q(`update ${table} set user_id = 'bob'`))).rejects.toThrow(/row-level security|foreign key|duplicate key/)
  })

  it("shows nothing without an identity, on the same connection that just served a user", async () => {
    await asUser(h.db, "alice", (q) => q(`select * from ${table}`))
    const rows = await h.db.tx(async (q) => {
      await q("set local role mf_api")
      return (await q(`select * from ${table}`)).rows
    })
    expect(rows).toEqual([])
  })
})

describe("a reused connection", () => {
  it("carries no identity after commit or rollback", async () => {
    const setting = () =>
      h.db.tx(async (q) => (await q<{ u: string | null; l: string | null; r: string }>("select current_setting('app.user_id', true) as u, current_setting('app.link_hash', true) as l, current_user as r")).rows[0]!)
    // A custom setting is NULL until first used on a connection and "" afterwards; both mean nobody.
    const clean = (s: { u: string | null; l: string | null; r: string }) => !s.u && !s.l && s.r === "mf_app"
    await asUser(h.db, "alice", (q) => q("select 1"))
    expect(await setting()).toSatisfy(clean)
    await expect(asUser(h.db, "alice", (q) => q("select 1/0"))).rejects.toThrow()
    expect(await setting()).toSatisfy(clean)
  })

  it("keeps interleaved users apart", async () => {
    const seen = await Promise.all(Array.from({ length: 20 }, (_, i) => {
      const user = i % 2 ? "alice" : "bob"
      return asUser(h.db, user, async (q) => ({ user, rows: (await q<{ user_id: string }>("select distinct user_id from prs")).rows }))
    }))
    for (const s of seen) expect(s.rows).toEqual([{ user_id: s.user }])
  })

  it("refuses to start with an empty identity", async () => {
    await expect(asUser(h.db, "", (q) => q("select 1"))).rejects.toThrow(/without an identity/)
  })
})

describe("link access in the database", () => {
  it("reads only the one link and its snapshot, and writes nothing", async () => {
    await asLinkHolder(h.db, await sha256(tokenA), async (q) => {
      expect((await q("select user_id from context_links")).rows).toEqual([{ user_id: "alice" }])
      expect((await q("select user_id from context_snapshots")).rows).toEqual([{ user_id: "alice" }])
      for (const t of ["accounts", "prs", "file_states", "briefs", "chat_messages"]) expect((await q(`select * from ${t}`)).rows).toEqual([])
      expect((await q("delete from context_links returning 1")).rows).toEqual([])
      expect((await q("delete from context_snapshots returning 1")).rows).toEqual([])
      expect((await q("update context_links set revoked_at = null returning 1")).rows).toEqual([])
    })
  })

  it("sees nothing for a wrong hash", async () => {
    await asLinkHolder(h.db, "0".repeat(64), async (q) => {
      expect((await q("select * from context_links")).rows).toEqual([])
      expect((await q("select * from context_snapshots")).rows).toEqual([])
    })
    expect(tokenB).not.toBe(tokenA)
  })

  it("cannot point a link at another user's snapshot", async () => {
    const bobs = (await h.owner<{ id: string }>("select id from context_snapshots where user_id = 'bob'"))[0]!.id
    await expect(
      asUser(h.db, "alice", (q) => q("insert into context_links (user_id, pr_id, snapshot_id, token_hash, expires_at) values ('alice', 'p', $1, $2, now() + interval '1 day')", [bobs, "a".repeat(64)])),
    ).rejects.toThrow(/foreign key/)
  })
})

describe("what is counted and listed per user", () => {
  it("never includes another user's", async () => {
    const usage = () => h.owner("select bytes, purged_seq from accounts where user_id = 'bob'")
    const before = await usage()
    await asUser(h.db, "alice", async (q) => {
      expect((await q("update accounts set bytes = 0, purged_seq = 9 where user_id = 'bob' returning 1")).rows).toEqual([])
      expect((await q("update prs set size = 0, deleted_at = null where user_id = 'bob' returning 1")).rows).toEqual([])
      expect((await q("select distinct user_id from context_links where pr_id = 'acme-widgets-7'")).rows).toEqual([{ user_id: "alice" }])
    })
    expect(await usage()).toEqual(before)
  })
})
