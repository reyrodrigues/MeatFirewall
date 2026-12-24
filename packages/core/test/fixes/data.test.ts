/** Item 17: what the data folder holds, and clearing only what can be fetched or computed again. */
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { methods } from "@meatfirewall/shared"
import { importLegacy, openStore } from "../../src/store/index.ts"
import { setup } from "../server/fakes.ts"

const clock = { now: () => 5000 }

describe("17: data.usage and data.clearCaches", () => {
  test("reports the folder and the last import, and keeps everything that was made by hand", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "mf-data-"))
    mkdirSync(path.join(home, "prs"))
    mkdirSync(path.join(home, "logs"))
    writeFileSync(path.join(home, "logs", "app.log"), "x".repeat(100))
    writeFileSync(path.join(home, "prs", "broken.json"), "{")
    const store = openStore({ home, clock })
    importLegacy({ legacyHome: home, store })
    const t = setup({ store, home })
    store.putPR({
      id: "o-r-1",
      url: "https://github.com/o/r/pull/1",
      owner: "o",
      repo: "r",
      number: 1,
      agent: "manual",
      sessions: [],
      createdAt: 1,
      updatedAt: 1,
    })
    store.putCache("o-r-1", "diffs", "d".repeat(1000))
    store.putCache("o-r-1", "publish:reviews", { a: "done" })
    store.putTouches({ agent: "opencode", sessionId: "s" }, { sig: "1", touches: [] })
    store.putConnection({
      id: "c",
      name: "n",
      kind: "openai-compatible",
      presetId: "custom",
      baseUrl: "https://a.example",
      hasKey: true,
      createdAt: 1,
    })
    store.putModels("c", [])
    store.updateFileState("o-r-1", "a.ts", (s) => ({ ...s, reviewed: true, verdict: { verdict: "approved", at: 1, diffHash: "h" } }))
    store.putMessage({ id: "m", prId: "o-r-1", path: "a.ts", role: "user", text: "hi", status: "done", createdAt: 1 })

    const usage = methods["data.usage"].output.parse(await t.call("data.usage"))
    expect(usage).toMatchObject({ home, logsBytes: 100, legacyBytes: 1 })
    expect(usage.databaseBytes).toBeGreaterThan(0)
    expect(usage.cacheBytes).toBeGreaterThan(1000)
    expect(usage.lastImport).toMatchObject({
      at: 5000,
      counts: { prs: { found: 1, imported: 0, present: 0, dropped: 1 } },
      skipped: [{ item: "prs/broken.json" }],
    })

    const { freedBytes } = await t.call("data.clearCaches")
    expect(freedBytes).toBe(usage.cacheBytes)
    expect((await t.call("data.usage")).cacheBytes).toBe(0)
    expect(store.getCache("o-r-1", "diffs")).toBeUndefined()
    expect(store.getTouches({ agent: "opencode", sessionId: "s" })).toBeUndefined()
    expect(store.getModels("c")).toBeUndefined()
    expect(store.getCache("o-r-1", "publish:reviews")).toBeDefined()
    expect(store.listFileStates("o-r-1")[0]!.verdict).toBeDefined()
    expect(store.listMessages("o-r-1")).toHaveLength(1)
    expect(store.listConnections()).toHaveLength(1)
    store.close()
  })
})
