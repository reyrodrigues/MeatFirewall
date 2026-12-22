/** Review findings 20 and 21: every change to what a row shows is announced, and nothing else. */
import { describe, expect, test } from "bun:test"
import { diffOf, file, setup } from "../server/fakes.ts"

const PR = { prId: "o-r-1" }
const A = { ...PR, path: "a.ts" }

describe("20, 21: pr.updated", () => {
  const ready = async () => {
    const t = setup()
    t.addPR()
    await t.call("prs.get", PR)
    await t.idle()
    const updates = () => t.emitted.filter((e) => e.event === "pr.updated").length
    t.emitted.length = 0
    return { t, updates }
  }

  test("prs.refresh announces the new data, after it is there", async () => {
    const { t } = await ready()
    let seen = 0
    t.events.subscribe((event) => void (event === "pr.updated" && (seen = t.github.calls.filter((c) => c.force).length)))
    t.github.diff["a.ts"] = diffOf("a.ts", "+NEW")
    await t.call("prs.refresh", PR)
    expect(t.emitted.map((e) => e.event)).toContain("pr.updated")
    // Details, files, diffs, and the comments on the pull request.
    expect(seen).toBe(4)
  })

  test("verdicts and the reviewed flag announce a change once, and a repeat or a read not at all", async () => {
    const { t, updates } = await ready()
    await t.call("verdicts.set", { ...A, verdict: "none" })
    await t.call("files.setReviewed", { ...A, reviewed: false })
    expect(updates()).toBe(0)
    await t.call("verdicts.set", { ...A, verdict: "approved" })
    expect(updates()).toBe(1)
    t.clock.advance(1000)
    await t.call("verdicts.set", { ...A, verdict: "approved" })
    expect(updates()).toBe(1)
    await t.call("verdicts.set", { ...A, verdict: "changes", note: "no" })
    await t.call("verdicts.set", { ...A, verdict: "none" })
    await t.call("files.setReviewed", { ...A, reviewed: true })
    expect(updates()).toBe(4)
    await t.call("files.setReviewed", { ...A, reviewed: true })
    // What a listener does in response must not announce again.
    await t.call("prs.get", PR)
    await t.call("files.diff", A)
    await t.call("files.focus", A)
    expect(updates()).toBe(4)
    expect(t.emitted.some((e) => e.event === "prs.changed")).toBe(false)
  })

  test("files.focus announces only a change of chunk progress", async () => {
    const t = setup()
    t.addPR()
    t.github.list = [file("a.ts", { additions: 1600, deletions: 0 })]
    t.github.diff = { "a.ts": diffOf("a.ts", Array.from({ length: 28 }, (_, i) => `+${i}`).join("\n")) }
    await t.call("files.diff", A)
    const updates = () => t.emitted.filter((e) => e.event === "pr.updated").length
    await t.call("files.focus", { ...A, chunkIndex: 0 })
    expect(updates()).toBe(0)
    await t.call("files.focus", { ...A, chunkIndex: 1, markReviewed: 0 })
    expect(updates()).toBe(1)
    await t.call("files.focus", { ...A, chunkIndex: 1, markReviewed: 0 })
    await t.call("files.diff", A)
    expect(updates()).toBe(1)
  })
})
