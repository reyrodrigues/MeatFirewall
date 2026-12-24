/** Review findings 5 to 8, 10, 12 to 16. */
import "../publish/setup.ts"
import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { AppError, type ChatMessage } from "@meatfirewall/shared"
import { touchesFromTool } from "../../src/sessions/touches.ts"
import { importLegacy, openStore } from "../../src/store/index.ts"
import { World } from "../publish/fakes.ts"
import { deferred, setup } from "../server/fakes.ts"

const PR = { prId: "o-r-1" }
const temp = () => mkdtempSync(path.join(tmpdir(), "mf-rest-"))
const record = {
  id: "a-b-1",
  url: "https://github.com/a/b/pull/1",
  owner: "a",
  repo: "b",
  number: 1,
  agent: "manual" as const,
  sessions: [],
  createdAt: 1,
  updatedAt: 1,
}
const clock = { now: () => 5000 }

const PASSWORD = "Sup3rS3cretPassw0rd!xyz"
const TOKEN = "ghp_" + "aB3dE6gH9".repeat(4)
/** `secret` starting `keep` characters before the cut at `at`. */
const straddling = (secret: string, at: number, keep: number) => `${"x ".repeat(at).slice(0, at - keep - 1)} ${secret}`
const published = async (change: string) => {
  const w = World.ready()
  w.touches["src/a.ts"] = [{ change }]
  return (await w.publish.contextPreview(w.input)).body
}

describe("5: half a secret is never published", () => {
  const change = (tool: string, input: Record<string, unknown>) => touchesFromTool(tool, input, {})[0]!.change!

  test("transcript text is redacted before it is cut", () => {
    for (const secret of [TOKEN, `password: "${PASSWORD}"`]) {
      const cut = secret.startsWith("ghp_") ? 18 : 24
      for (const text of [
        change("Edit", { file_path: "/a", old_string: "", new_string: straddling(secret, 450, cut) }),
        change("Edit", { file_path: "/a", old_string: straddling(secret, 450, cut), new_string: "y" }),
        change("MultiEdit", { file_path: "/a", edits: [{ old_string: "", new_string: straddling(secret, 450, cut) }] }),
        change("Write", { file_path: "/a", content: straddling(secret, 300, cut) }),
        change("apply_patch", { patch: `*** Update File: a\n${straddling(secret, 875, cut)}` }),
      ]) {
        expect(text).not.toContain("ghp_aB3")
        expect(text).not.toContain("Sup3r")
      }
    }
  })

  test("what was cached already loses the last token of each cut field", async () => {
    const half = PASSWORD.slice(0, 12)
    const line = `${"x ".repeat(300).slice(0, 450 - 24)} password: "${half}`.slice(-450)
    expect(line).toHaveLength(450)
    for (const text of [`+ ${line}`, `- ${line}\n+ y`, `(wrote 9 lines)\n${line.slice(-300)}`, `fragment password: "${half}…`]) {
      expect(await published(text)).not.toContain("Sup3r")
    }
    expect(await published("+ a short and whole change")).toContain("whole change")
  })
})

describe("6: imported briefs are the author's own or not at all", () => {
  test("a brief taken from another commenter is dropped", () => {
    const legacy = temp()
    mkdirSync(path.join(legacy, "prs"))
    mkdirSync(path.join(legacy, "cache/a-b-1"), { recursive: true })
    writeFileSync(path.join(legacy, "prs/a-b-1.json"), JSON.stringify(record))
    writeFileSync(path.join(legacy, "cache/a-b-1/details.json"), JSON.stringify({ at: 1, data: { author: "Real-Author" } }))
    const brief = (model: string) => ({
      lowTouch: false,
      severity: 1,
      title: "T",
      what: "w",
      why: "y",
      intent: "matches",
      concerns: [],
      steps: [],
      sessions: [],
      diffHash: "abcd",
      model,
      createdAt: 1,
    })
    writeFileSync(
      path.join(legacy, "cache/a-b-1/prereview.json"),
      JSON.stringify({
        briefs: { "evil.ts": brief("imported from @stranger"), "good.ts": brief("imported from @real-author"), "local.ts": brief("m") },
      }),
    )
    const store = openStore({ home: temp(), clock })
    const { counts, skipped } = importLegacy({ legacyHome: legacy, store })
    expect(
      store
        .listBriefs("a-b-1")
        .map((b) => b.path)
        .sort(),
    ).toEqual(["good.ts", "local.ts"])
    expect(counts.briefs).toEqual({ found: 3, imported: 2, present: 0, dropped: 1 })
    expect(skipped.map((s) => s.item).join()).toContain("evil.ts")
    store.close()
  })
})

describe("7: a slow list does not feed itself", () => {
  const slow = async (t: ReturnType<typeof setup>) => {
    const gate = deferred()
    t.github.gate = { details: gate.promise }
    const out = (await t.call("prs.list")).prs[0]
    gate.resolve()
    await Bun.sleep(1)
    return out
  }
  const announced = (t: ReturnType<typeof setup>) => t.emitted.filter((e) => e.event === "prs.changed").length

  test("a late result is announced only when it is fresh and new", async () => {
    const t = setup({ listBudgetMs: 5 })
    t.addPR()
    await slow(t)
    expect(announced(t)).toBe(1)
    await slow(t)
    expect(announced(t)).toBe(1)
    t.github.info = { ...t.github.info, title: "Renamed" }
    t.github.stale = true
    await slow(t)
    expect(announced(t)).toBe(1)
    t.clock.advance(3_600_000)
    t.github.stale = false
    await slow(t)
    expect(announced(t)).toBe(2)
  })

  test("after a failure it waits longer each time before asking again", async () => {
    const t = setup({ listBudgetMs: 5 })
    t.addPR()
    t.github.fail = { details: new AppError("timeout", "slow") }
    const asked = async () => (await t.call("prs.list"), t.github.count("details"))
    expect(await asked()).toBe(1)
    expect(await asked()).toBe(1)
    t.clock.advance(31_000)
    expect(await asked()).toBe(2)
    t.clock.advance(31_000)
    expect(await asked()).toBe(2)
    t.clock.advance(31_000)
    expect(await asked()).toBe(3)
  })
})

describe("8: a conflict is not GitHub refusing the diff", () => {
  test("verdicts read as unverifiable and the error is shown", async () => {
    const t = setup()
    t.addPR()
    await t.call("verdicts.set", { ...PR, path: "a.ts", verdict: "approved" })
    t.github.fail = { diffs: new AppError("conflict", "The pull request changed while it was being read.") }
    const view = await t.call("prs.get", PR)
    expect(view.error?.code).toBe("conflict")
    expect(view.files[0].verdictStale).toBe(true)
  })
})

describe("10: a question is published only with its own answer", () => {
  test("withdrawn and queued questions are left out", async () => {
    const w = World.ready()
    let at = 0
    const say = (role: "user" | "assistant", text: string, status: ChatMessage["status"]) =>
      w.store.messages.push({ id: `${++at}`, prId: w.input.prId, path: "src/a.ts", role, text, status, createdAt: at })
    say("user", "WITHDRAWN", "stopped")
    say("user", "unanswered", "done")
    say("user", "asked", "done")
    say("user", "QUEUED", "queued")
    say("assistant", "the answer", "done")
    const { body, counts } = await w.publish.contextPreview(w.input)
    expect(counts.qa).toBe(1)
    expect(body).toContain("asked")
    for (const not of ["WITHDRAWN", "QUEUED", "unanswered"]) expect(body).not.toContain(not)
  })
})

describe("12: the publish-once log outlives the PR", () => {
  test("removing and adding a PR keeps it, also for logs written before", () => {
    const home = temp()
    let store = openStore({ home, clock })
    store.putPR(record)
    store.setPublishState(record.url, "k", "unknown")
    store.deletePR("a-b-1")
    store.putPR(record)
    expect(store.getPublishState(record.url.toUpperCase().replace("HTTPS", "https"), "k")).toBe("unknown")
    store.setPublishState(record.url, "k", undefined)
    expect(store.getPublishState(record.url, "k")).toBeUndefined()
    store.close()

    // A database from before, with the log among GitHub's caches.
    const db = new Database(path.join(home, "app.db"))
    db.exec("DROP TABLE publish_log; DROP TABLE line_comments; DROP TABLE peer_comments; PRAGMA user_version = 3")
    db.query("INSERT INTO gh_cache (pr_id, kind, at, data) VALUES ('a-b-1', 'publish:reviews', 1, ?)").run(JSON.stringify({ old: "done" }))
    db.close()
    store = openStore({ home, clock })
    expect(store.getPublishState(record.url, "old")).toBe("done")
    expect(store.getCache("a-b-1", "publish:reviews")).toBeUndefined()
    store.close()
  })
})

describe("13: a stale change request on a low-touch file still blocks", () => {
  test("it is listed and nothing can be approved", async () => {
    const w = World.ready()
    w.github.login = "reviewer"
    w.addFile("bun.lock")
    w.verdict("bun.lock", "changes", "backdoor", "old-hash")
    const plan = await w.publish.plan(w.input)
    expect(plan).toMatchObject({ ready: false, stale: ["bun.lock"] })
    const err = await w.publish
      .submitReview({ ...w.input, event: "APPROVE", body: plan.body, expectedHeadSha: plan.headSha, planHash: plan.planHash })
      .catch((e) => e)
    expect(err.code).toBe("conflict")
    expect(err.message).toContain("bun.lock")
    expect(w.github.writes).toEqual([])
  })
})

describe("14: a database that cannot be opened is explained, not crash-looped", () => {
  const talk = async (home: string) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../src/main.ts")], {
      env: { ...process.env, MEATFIREWALL_HOME: home },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    })
    const send = (id: number, method: string, params: unknown = {}) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    void send(1, "core.hello")
    void send(2, "prs.list")
    void send(3, "host.setSecret", { connectionId: "c", secret: "k", replay: true })
    void child.stdin.end()
    const lines = (await new Response(child.stdout).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    return {
      code: await child.exited,
      hello: lines.find((l) => l.id === 1),
      list: lines.find((l) => l.id === 2),
      secret: lines.find((l) => l.id === 3),
    }
  }

  test("a newer and a damaged database answer hello and give the reason to everything else", async () => {
    const newer = temp()
    openStore({ home: newer, clock }).close()
    const db = new Database(path.join(newer, "app.db"))
    db.exec("PRAGMA user_version = 99")
    db.close()
    const damaged = temp()
    writeFileSync(path.join(damaged, "app.db"), "this is not a database".repeat(100))
    for (const [home, words] of [
      [newer, "newer version"],
      [damaged, "damaged"],
    ] as const) {
      const r = await talk(home)
      expect(r.code).toBe(0)
      expect(r.hello.result.home).toBe(home)
      expect(r.list.error.data.code).toBe("conflict")
      expect(r.list.error.message).toContain(words)
      // An error, not a refusal: the host must keep the key.
      expect(r.secret.error).toBeDefined()
    }
  }, 30_000)
})

describe("16: head_moved refreshes the PR", () => {
  test("every submit method", async () => {
    const moved = async () => {
      throw new AppError("head_moved", "moved")
    }
    for (const [method, params] of [
      ["submit.plan", PR],
      ["submit.review", { ...PR, event: "APPROVE", body: "", expectedHeadSha: "h", planHash: "p" }],
      ["submit.contextPreview", PR],
      ["submit.context", { ...PR, expectedHeadSha: "h", previewHash: "p" }],
    ] as const) {
      const t = setup({
        publish: { plan: moved, submitReview: moved, contextPreview: moved, publishContext: moved, resolveContext: moved },
      })
      t.addPR()
      await expect(t.call(method, params)).rejects.toMatchObject({ code: "head_moved" })
      await t.idle()
      expect(t.github.calls.some((c) => c.force)).toBe(true)
      expect(t.emitted.map((e) => e.event)).toContain("pr.updated")
    }
  })
})
