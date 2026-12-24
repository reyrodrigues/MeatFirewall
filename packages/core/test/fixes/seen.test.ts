/** Review findings 1 to 3: nothing may count as seen that the person was not shown. */
import { describe, expect, test } from "bun:test"
import { isPureRename } from "@meatfirewall/shared"
import { lowTouchReason } from "../../src/server/lowtouch.ts"
import { diffOf, file, setup } from "../server/fakes.ts"
import { World } from "../publish/fakes.ts"

const PR = { prId: "o-r-1" }
const rowOf = (view: any, path: string) => view.files.find((f: any) => f.path === path)
/** What GitHub sends past its diff limits: a changed source file with no counts and no patch. */
const bare = (path: string, extra = {}) => file(path, { additions: 0, deletions: 0, patch: undefined, sha: "a".repeat(40), ...extra })
const renamed = (from: string, to: string, similarity: number) =>
  `diff --git a/${from} b/${to}\nsimilarity index ${similarity}%\nrename from ${from}\nrename to ${to}`
const binary = (path: string) =>
  `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\nBinary files a/${path} and b/${path} differ`

describe("1: a file without a diff is low touch only when it is proven binary", () => {
  test("a source file GitHub gave no diff for needs a verdict", () => {
    for (const status of ["modified", "added", "removed"]) {
      expect(lowTouchReason(bare("src/auth.ts", { status }), undefined)).toBeUndefined()
    }
    expect(lowTouchReason(bare("Makefile"), undefined)).toBeUndefined()
  })
  test("binaries also require a verdict unless explicitly matched by lowTouchPatterns", () => {
    expect(lowTouchReason(bare("img/logo.PNG"), undefined)).toBeUndefined()
    expect(lowTouchReason(bare("blob.dat"), binary("blob.dat"))).toBeUndefined()
    expect(lowTouchReason(bare("img/logo.PNG"), undefined, ["*.PNG"])).toContain("low-touch pattern")
    expect(lowTouchReason(bare("x.png", { additions: 3 }), undefined)).toBeUndefined()
  })
  test("prs.get asks for a verdict and says why; an old 'binary' brief does not excuse it", async () => {
    const t = setup()
    t.addPR()
    t.github.list = [bare("src/auth.ts"), file("b.ts")]
    t.github.diff = { "b.ts": diffOf("b.ts") }
    const first = rowOf(await t.call("prs.get", PR), "src/auth.ts")
    expect(first).toMatchObject({ lowTouch: false, lowTouchReason: null, noDiffReason: "GitHub gave no diff" })
    t.store.putBrief("o-r-1", {
      v: 2,
      path: "src/auth.ts",
      lowTouch: true,
      lowTouchReason: "Binary: there is no text to show.",
      severity: 0,
      title: "Binary",
      what: "",
      why: "",
      intent: "matches",
      concerns: [],
      steps: [],
      sessions: [],
      diffHash: first.diffHash,
      origin: "local",
      createdAt: 1,
    })
    expect(rowOf(await t.call("prs.get", PR), "src/auth.ts").lowTouch).toBe(false)
  })
  test("an approval is not ready while such a file has no verdict", async () => {
    const w = World.ready()
    w.github.author = "other"
    w.github.fileList.push({ path: "src/auth.ts", status: "modified", additions: 0, deletions: 0, sha: "b".repeat(40) })
    const plan = await w.publish.plan(w.input)
    expect(plan).toMatchObject({ ready: false, total: 2, unseen: ["src/auth.ts"] })
  })
})

describe("2: a pure rename is proven by the diff", () => {
  const moved = { status: "renamed", additions: 0, deletions: 0 }
  test("only similarity index 100% counts", () => {
    expect(isPureRename(moved, renamed("a", "b", 100))).toBe(true)
    expect(isPureRename(moved, renamed("a", "b", 62))).toBe(false)
    expect(isPureRename(moved, undefined)).toBe(false)
  })
  test("a renamed and changed binary-like file is not a move", async () => {
    const t = setup()
    t.addPR()
    t.github.list = [
      bare("lib/b.dat", { status: "renamed", previousPath: "lib/a.dat" }),
      bare("src/new.ts", { status: "renamed", previousPath: "src/old.ts" }),
      bare("pure.ts", { status: "renamed", previousPath: "was.ts" }),
    ]
    t.github.diff = { "lib/b.dat": renamed("lib/a.dat", "lib/b.dat", 62), "pure.ts": renamed("was.ts", "pure.ts", 100) }
    const view = await t.call("prs.get", PR)
    expect(rowOf(view, "lib/b.dat")).toMatchObject({ pureRename: false, lowTouch: false })
    expect(rowOf(view, "src/new.ts")).toMatchObject({ pureRename: false, lowTouch: false, noDiffReason: "GitHub gave no diff" })
    expect(rowOf(view, "pure.ts")).toMatchObject({ pureRename: true, lowTouch: true })
  })
  test("a rename without a diff is listed as unseen when publishing", async () => {
    const w = World.ready()
    w.github.author = "other"
    w.github.fileList.push({
      path: "bin/new.wasm",
      previousPath: "bin/old.wasm",
      status: "renamed",
      additions: 0,
      deletions: 0,
      sha: "c".repeat(40),
    })
    expect((await w.publish.plan(w.input)).unseen).toEqual(["bin/new.wasm"])
  })
})

describe("3: a reviewed chunk stays reviewed only while its code is the same", () => {
  // The fake splits every ten lines into a chunk. The first block is short by the two header lines, so chunk i holds word i.
  const chunked = (words: string[]) =>
    diffOf("big.ts", words.flatMap((w, n) => Array.from({ length: n ? 10 : 8 }, (_, i) => `+${w} ${i}`)).join("\n"))
  const at = async (words: string[], reviewed: number[]) => {
    const t = setup()
    t.addPR()
    t.github.list = [file("big.ts", { additions: 1600, deletions: 0 })]
    t.github.diff = { "big.ts": chunked(words) }
    await t.call("files.diff", { ...PR, path: "big.ts" })
    for (const i of reviewed) await t.call("files.focus", { ...PR, path: "big.ts", chunkIndex: i, markReviewed: i })
    return t
  }
  const progressOf = async (t: Awaited<ReturnType<typeof at>>) => (await t.call("files.diff", { ...PR, path: "big.ts" })).progress

  test("changed content is unreviewed, even with the same number of chunks", async () => {
    const t = await at(["safe", "one", "two", "three"], [0, 1, 2])
    const before = await progressOf(t)
    expect(before.reviewed).toEqual([0, 1, 2])
    t.github.diff = { "big.ts": chunked(["safe", "rm -rf", "two", "three"]) }
    const after = await progressOf(t)
    expect(after.total).toBe(before.total)
    expect(after.reviewed).toEqual([0, 2])
  })
  test("progress with no content tie, as imported from the plugin, is dropped", async () => {
    const t = await at(["a", "b"], [])
    const { total } = await progressOf(t)
    t.store.updateFileState("o-r-1", "big.ts", (s) => ({ ...s, progress: { current: 1, total, reviewed: [0, 1] } }))
    expect((await t.call("prs.get", PR)).files[0].progress).toMatchObject({ reviewed: [], total })
    expect(await progressOf(t)).toMatchObject({ current: 1, reviewed: [] })
  })
  test("a chunk the person was not shown is not marked: the diff moved after files.diff", async () => {
    const t = await at(["a", "b"], [])
    t.github.diff = { "big.ts": chunked(["evil", "b"]) }
    const { progress } = await t.call("files.focus", { ...PR, path: "big.ts", chunkIndex: 0, markReviewed: 0 })
    expect(progress.reviewed).toEqual([])
  })
})
