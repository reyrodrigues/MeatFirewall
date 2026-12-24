import { describe, expect, test } from "bun:test"
import { AppError } from "@meatfirewall/shared"
import { checkBaseUrl, MODEL_CACHE_MS } from "../../src/server/config.ts"
import { lowTouchReason, matchesPattern } from "../../src/server/lowtouch.ts"
import { deferred, file, setup } from "./fakes.ts"

const input = { name: "Host", kind: "openai-compatible", presetId: "custom", baseUrl: "https://api.example.com/v1" }
const save = async (t: ReturnType<typeof setup>, extra: object = {}) =>
  (await t.call("connections.save", { ...input, ...extra })).connection

describe("connections", () => {
  test("changing the address drops the key, renaming does not", async () => {
    const t = setup()
    const c = await save(t)
    expect(c).toMatchObject({ hasKey: false, createdAt: 1000 })
    await t.call("host.setSecret", { connectionId: c.id, secret: "sk-test-value" })
    expect((await save(t, { id: c.id, name: "Renamed" })).hasKey).toBe(true)
    expect((await save(t, { id: c.id, baseUrl: "https://elsewhere.example.com" })).hasKey).toBe(false)
    expect(t.llm.secrets.size).toBe(0)
    await expect(save(t, { id: "gone" })).rejects.toMatchObject({ code: "not_found" })
  })

  test("a coding agent has no address, and only a coding agent goes without", async () => {
    const t = setup()
    const agent = { name: "Claude Code", kind: "cli", presetId: "claude-code", baseUrl: "https://ignored.example.com" }
    const c = await save(t, agent)
    expect(c).toMatchObject({ kind: "cli", baseUrl: "", hasKey: false })
    expect(await save(t, { ...agent, id: c.id, name: "Renamed" })).toMatchObject({ id: c.id, name: "Renamed" })
    await expect(save(t, { ...agent, presetId: "custom" })).rejects.toMatchObject({ code: "invalid_input" })
    await expect(save(t, { ...agent, kind: "anthropic" })).rejects.toMatchObject({ code: "invalid_input" })
  })

  test("delete clears the key and the chosen reviewer model", async () => {
    const t = setup()
    const c = await save(t)
    t.store.updateSettings({ reviewerModel: { connectionId: c.id, modelId: "m" } })
    await t.call("connections.delete", { id: c.id })
    expect(t.store.listConnections()).toEqual([])
    expect(t.store.getSettings().reviewerModel).toBeNull()
  })

  test("deleting the chat model's host goes back to the reviewer model, and leaves that alone", async () => {
    const t = setup()
    const chat = await save(t)
    const reviewer = { connectionId: "other", modelId: "m" }
    t.store.updateSettings({ reviewerModel: reviewer, chatModel: { connectionId: chat.id, modelId: "m" } })
    await t.call("connections.delete", { id: chat.id })
    expect(t.store.getSettings()).toMatchObject({ reviewerModel: reviewer, chatModel: null })
  })

  test("test records the result", async () => {
    const t = setup()
    const c = await save(t)
    t.llm.testResult = { ok: false, latencyMs: 5, error: { code: "llm_auth", message: "Bad key sk-abcdefghijkl" } }
    const result = await t.call("connections.test", { id: c.id })
    expect(result.error.message).toBe("Bad key [redacted]")
    expect(t.store.listConnections()[0]!.lastTest).toMatchObject({ ok: false, at: 1000 })
  })

  test("rejects plain http to public hosts and credentials in the address", () => {
    for (const ok of ["https://a.com", "http://localhost:11434/v1", "http://127.0.0.1:1234", "http://192.168.1.9", "http://[::1]:8000"])
      checkBaseUrl(ok)
    for (const bad of [
      "http://a.com",
      "http://127.evil.com",
      "http://169.254.169.254/latest/meta-data",
      "ftp://localhost",
      "https://key@a.com",
      "nope",
    ])
      expect(() => checkBaseUrl(bad)).toThrow()
  })

  test("a bad secret request never echoes the secret", async () => {
    const t = setup()
    const error = await t.call("host.setSecret", { secret: "sk-supersecretvalue" }).catch((e) => e)
    expect(error.message).not.toContain("supersecret")
  })

  test("settings.update rejects toolPaths pointing to unrelated binaries", async () => {
    const t = setup()
    await expect(t.call("settings.update", { patch: { toolPaths: { gh: "/bin/sh" } } })).rejects.toMatchObject({ code: "invalid_input" })
    await expect(t.call("settings.update", { patch: { toolPaths: { gh: "relative/gh" } } })).rejects.toMatchObject({
      code: "invalid_input",
    })
    const ok = await t.call("settings.update", { patch: { toolPaths: { gh: "/opt/homebrew/bin/gh" } } })
    expect(ok.settings.toolPaths.gh).toBe("/opt/homebrew/bin/gh")
  })
})

describe("models.list", () => {
  test("caches, reports errors per host, keeps the old list on failure", async () => {
    const t = setup()
    const a = await save(t)
    const b = await save(t, { name: "B", manualModels: ["typed"] })
    t.llm.models = { [a.id]: ["m1"], [b.id]: new AppError("llm_auth", "Key rejected") }
    let r = await t.call("models.list")
    expect(r.models.map((m: any) => m.id)).toEqual(["m1", "typed"])
    expect(r.errors).toEqual([{ connectionId: b.id, message: "Key rejected" }])
    await t.call("models.list")
    expect(t.llm.listCalls.filter((id) => id === a.id)).toHaveLength(1)
    t.clock.advance(MODEL_CACHE_MS)
    t.llm.models[a.id] = new AppError("network", "No connection")
    r = await t.call("models.list")
    expect(r.models.map((m: any) => m.id)).toContain("m1")
    expect(r.fetchedAt).toBe(1000)
  })

  test("concurrent calls share one request; a list from the old address is not cached", async () => {
    const t = setup()
    const a = await save(t)
    t.llm.models = { [a.id]: ["old-host-model"] }
    const gate = deferred()
    t.llm.gate = gate.promise
    const both = [t.call("models.list"), t.call("models.list")]
    await Bun.sleep(1)
    expect(t.llm.listCalls).toHaveLength(1)
    await save(t, { id: a.id, baseUrl: "https://new.example.com" })
    gate.resolve()
    await Promise.all(both)
    expect(t.store.getModels(a.id)!.models).toEqual([])
  })
})

describe("settings and tools", () => {
  test("merges top-level keys and validates", async () => {
    const t = setup()
    const { settings } = await t.call("settings.update", { patch: { prereview: { auto: false } } })
    expect(settings.prereview).toEqual({ auto: false, concurrency: 3, maxBriefTokens: 16000 })
    await expect(t.call("settings.update", { patch: { prereview: { concurrency: 99 } } })).rejects.toMatchObject({ code: "invalid_input" })
    await expect(t.call("settings.update", { patch: { apiKey: "x" } })).rejects.toMatchObject({ code: "invalid_input" })
    expect((await t.call("settings.get")).settings.prereview.auto).toBe(false)
  })

  test("reports tools, caches until rechecked", async () => {
    const t = setup()
    const r = await t.call("tools.status")
    expect(r.ghLogin).toBe("rey")
    expect(r.tools[0]).toEqual({ name: "gh", path: "/bin/gh", version: "2.4.1", ok: true, detail: null })
    expect(r.tools[3]).toMatchObject({ name: "opencode", ok: false, path: null })
    await t.call("tools.status")
    expect(t.tools.runs).toBe(2)
    t.github.login = undefined
    const again = await t.call("tools.status", { recheck: true })
    expect(again.ghLogin).toBeNull()
    expect(t.github.calls.filter((c) => c.kind === "viewer").map((c) => c.force)).toEqual([false, true])
    expect(again.tools[0].detail).toContain("gh auth status")
  })
})

describe("low touch", () => {
  test("lockfiles, generated paths, and binaries require a verdict unless matched by user patterns", () => {
    for (const p of ["a/package-lock.json", "go.sum", "dist/x.js", "a.min.css", "x_pb2.py", "t/__snapshots__/a.snap", "src/build.ts"]) {
      expect(lowTouchReason(file(p), "d")).toBeUndefined()
    }
    expect(lowTouchReason(file("dist/x.js"), "d", ["dist/"])).toContain("low-touch pattern")
    expect(lowTouchReason(file("gone", { status: "removed" }), undefined)).toBeUndefined()
  })
  test("patterns", () => {
    const yes: [string, string][] = [
      ["a/b/x.gen.ts", "*.gen.ts"],
      ["vendor/x.go", "vendor/"],
      ["a/vendor/x.go", "vendor"],
      ["docs/a/b.md", "docs/**/*.md"],
      ["docs/b.md", "docs/**/*.md"],
      ["src/i18n/en.json", "/src/i18n/*.json"],
    ]
    const no: [string, string][] = [
      ["a/x.ts", "*.gen.ts"],
      ["vendorx/a", "vendor/"],
      ["vendor", "vendor/"],
      ["lib/docs/a.md", "docs/*.md"],
      ["a.ts", ""],
      ["a.ts", "# comment"],
      ["axts", "a.ts"],
    ]
    for (const [path, pattern] of yes) expect([path, pattern, matchesPattern(path, pattern)]).toEqual([path, pattern, true])
    for (const [path, pattern] of no) expect([path, pattern, matchesPattern(path, pattern)]).toEqual([path, pattern, false])
  })
})
