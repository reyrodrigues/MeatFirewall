import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { importLegacy, LEGACY_DIFF_HASH } from "../../src/store/index.ts"
import { cleanup, open, pr, tempHome } from "./helpers.ts"

cleanup()

const FIXTURE = path.join(import.meta.dir, "../../../../fixtures/1A/legacy")
const SID = "11111111-aaaa-bbbb-cccc-000000000001"

/** Every entry's mode, modification time and content. */
function fingerprint(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = path.join(dir, e.name)
    const s = lstatSync(file)
    const content = e.isFile() ? createHash("sha1").update(readFileSync(file)).digest("hex") : ""
    return [`${file} ${s.mode} ${s.mtimeMs} ${content}`, ...(e.isDirectory() ? fingerprint(file) : [])]
  })
}

function setup() {
  const home = tempHome()
  const legacyHome = path.join(path.dirname(home), "legacy")
  cpSync(FIXTURE, legacyHome, { recursive: true })
  // Things that cannot live in git: a folder and a looping link posing as records.
  mkdirSync(path.join(legacyHome, "prs/folder.json"))
  symlinkSync("loop.json", path.join(legacyHome, "prs/loop.json"))
  return { legacyHome, store: open(home) }
}

describe("legacy import", () => {
  test("imports what it can, reports the rest and leaves the old files alone", () => {
    const { legacyHome, store } = setup()
    const before = fingerprint(legacyHome)
    const { counts, skipped } = importLegacy({ legacyHome, store })
    expect(fingerprint(legacyHome)).toEqual(before)

    for (const c of Object.values(counts)) expect(c.imported + c.present + c.dropped).toBe(c.found)
    expect(counts).toEqual({
      prs: { found: 9, imported: 3, present: 0, dropped: 6 },
      sessions: { found: 2, imported: 1, present: 0, dropped: 1 },
      verdicts: { found: 3, imported: 2, present: 0, dropped: 1 },
      progress: { found: 2, imported: 1, present: 0, dropped: 1 },
      briefs: { found: 5, imported: 3, present: 0, dropped: 2 },
      remoteContexts: { found: 2, imported: 1, present: 0, dropped: 1 },
      sessionIndex: { found: 3, imported: 2, present: 0, dropped: 1 },
      touches: { found: 3, imported: 1, present: 0, dropped: 2 },
    })
    const items = skipped.map((s) => `${s.item}: ${s.reason}`).join("\n")
    for (const expected of [
      "prs/truncated.json: not valid JSON",
      "prs/empty.json: empty file",
      "prs/wrong-shape.json: not a PR record",
      "prs/no-url.json: incomplete PR record",
      "prs/folder.json: not a regular file",
      "prs/loop.json: could not be read",
      "reviewModel: no matching model host",
      "reviewer chat: the old chat lives in OpenCode",
      "cache/acme-orphan-9: no imported PR",
      "cache/acme-gizmos-4/prereview.json: not valid JSON",
      "remote-context.json: cannot confirm the PR author",
      "brief for src/stale.ts steps: step notes dropped",
      "touches/mystery.json: cannot tell which session",
    ])
      expect(items).toContain(expected)

    const widgets = store.getPR("acme-widgets-7")!
    expect(widgets.sessions.map((s) => s.sessionId)).toEqual([SID])
    expect(widgets.reviewModel).toBeUndefined()
    expect(widgets).toMatchObject({
      branch: "feature/hello",
      discoveredAt: 1200,
      createdAt: 900,
      updatedAt: 2300,
      contextComment: { id: 99 },
      submittedReview: { event: "COMMENT" },
    })
    expect(store.getPR("acme-gizmos-4")?.agent).toBe("manual")

    expect(store.listFileStates("acme-widgets-7")).toEqual([
      {
        path: "src/big.ts",
        reviewed: false,
        verdict: { verdict: "changes", note: "Split this.", at: 2001, diffHash: LEGACY_DIFF_HASH },
        progress: { current: 1, reviewed: [0], total: 3 },
      },
      { path: "src/greet.ts", reviewed: false, verdict: { verdict: "approved", at: 2000, diffHash: LEGACY_DIFF_HASH } },
    ])

    const greet = store.getBrief("acme-widgets-7", "src/greet.ts")!
    expect(greet).toMatchObject({ v: 2, severity: 3, origin: "local", model: "example/model-1" })
    expect(greet.steps).toEqual([
      { title: "Step 1", note: "Check the wording.", rows: [[4, 7]] },
      { title: "Step 2", note: "A comment.", rows: [[8, 10]] },
    ])
    expect(store.getBrief("acme-widgets-7", "src/stale.ts")?.steps).toEqual([])
    expect(store.getBrief("acme-widgets-7", "bun.lock")).toMatchObject({ lowTouch: true, severity: 0 })
    expect(store.getBrief("acme-widgets-7", "src/failed.ts")).toBeUndefined()

    expect(store.getRemoteContext("acme-gadgets-3")?.author).toBe("octo")
    expect(store.getRemoteContext("acme-gizmos-4")).toBeUndefined()
    expect(
      store
        .listSessions({ since: 0 })
        .map((s) => s.sessionId)
        .sort(),
    ).toEqual([SID, "conv-2"])
    expect(store.getTouches({ agent: "claude-code", sessionId: SID })?.touches).toHaveLength(1)
    expect(store.badRows()).toEqual([])
    store.close()
  })

  test("running again changes nothing", () => {
    const { legacyHome, store } = setup()
    const first = importLegacy({ legacyHome, store })
    const snapshot = () =>
      JSON.stringify([
        store.listPRs(),
        store.listFileStates("acme-widgets-7"),
        store.listBriefs("acme-widgets-7"),
        store.listSessions({ since: 0 }),
      ])
    const before = snapshot()
    const second = importLegacy({ legacyHome, store })
    expect(snapshot()).toBe(before)
    for (const [name, c] of Object.entries(second.counts)) {
      expect(c.imported).toBe(0)
      expect(c.found).toBe(first.counts[name as keyof typeof first.counts].found)
    }
    store.close()
  })

  test("never overwrites newer app data or brings back what was removed", () => {
    const { legacyHome, store } = setup()
    importLegacy({ legacyHome, store })
    store.updatePR("acme-widgets-7", (p) => ({ ...p, branch: "renamed", sessions: [], contextComment: undefined }))
    store.updateFileState("acme-widgets-7", "src/greet.ts", (s) => ({ ...s, verdict: { verdict: "changes", at: 1, diffHash: "real" } }))
    store.updateFileState("acme-widgets-7", "src/big.ts", (s) => ({ ...s, verdict: undefined }))
    store.putBrief("acme-widgets-7", { ...store.getBrief("acme-widgets-7", "src/greet.ts")!, title: "New" })
    store.deletePR("acme-gadgets-3")
    const again = importLegacy({ legacyHome, store })
    expect(store.getPR("acme-widgets-7")).toMatchObject({ branch: "renamed", sessions: [] })
    expect(store.getPR("acme-widgets-7")?.contextComment).toBeUndefined()
    const states = store.listFileStates("acme-widgets-7")
    expect(states.find((s) => s.path === "src/greet.ts")?.verdict?.diffHash).toBe("real")
    expect(states.find((s) => s.path === "src/big.ts")?.verdict).toBeUndefined()
    expect(store.getBrief("acme-widgets-7", "src/greet.ts")?.title).toBe("New")
    expect(store.getPR("acme-gadgets-3")).toBeUndefined()
    expect(again.skipped.some((s) => s.reason.includes("removed in the app"))).toBe(true)
    for (const c of Object.values(again.counts)) expect(c.imported + c.present + c.dropped).toBe(c.found)
    store.close()
  })

  test("picks up what the plugin added after the first import", () => {
    const { legacyHome, store } = setup()
    importLegacy({ legacyHome, store })
    const file = path.join(legacyHome, "prs/acme-widgets-7.json")
    const record = JSON.parse(readFileSync(file, "utf8"))
    record.sessions.push({ agent: "claude-code", sessionId: "later", recordedAt: 9000 })
    record.verdicts["src/greet.ts"] = { verdict: "changes", at: 9000 }
    writeFileSync(file, JSON.stringify(record))
    const { counts } = importLegacy({ legacyHome, store })
    expect(counts.sessions.imported).toBe(1)
    expect(counts.verdicts.imported).toBe(1)
    expect(store.getPR("acme-widgets-7")?.sessions.map((s) => s.sessionId)).toEqual([SID, "later"])
    expect(store.listFileStates("acme-widgets-7").find((s) => s.path === "src/greet.ts")?.verdict?.verdict).toBe("changes")
    store.close()
  })

  test("keeps a PR the app already had", () => {
    const { legacyHome, store } = setup()
    store.putPR(pr("acme-widgets-7", { branch: "mine" }))
    const { counts } = importLegacy({ legacyHome, store })
    expect(counts.prs.present).toBe(1)
    expect(store.getPR("acme-widgets-7")).toMatchObject({ branch: "mine", directory: "/work/widgets" })
    store.close()
  })

  test("a missing or empty old home is fine", () => {
    const home = tempHome()
    const store = open(home)
    for (const legacyHome of [path.join(home, "nowhere"), home]) {
      const { counts, skipped } = importLegacy({ legacyHome, store })
      expect(Object.values(counts).every((c) => c.found === 0)).toBe(true)
      expect(skipped).toEqual([])
    }
    store.close()
  })
})
