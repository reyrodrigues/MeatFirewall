import { diffLines } from "@meatfirewall/shared"
import { describe, expect, it } from "vitest"
import { fullRows, linesOf, MORE_LINES, reveal, withContext, type Shown } from "./context"
import { parseDiff } from "./parseDiff"

// 100 lines. Line 40 replaced one, line 80 and 81 are new; so old numbers run one behind from there, then three.
const file = Array.from({ length: 100 }, (_, i) => `l${i + 1}`)
const DIFF = [
  "@@ -37,7 +37,7 @@",
  " l37",
  " l38",
  " l39",
  "-was",
  "+l40",
  " l41",
  " l42",
  " l43",
  "@@ -77,6 +77,8 @@ f()",
  " l77",
  " l78",
  " l79",
  "+l80",
  "+l81",
  " l82",
  " l83",
  " l84",
].join("\n")
const lines = diffLines(DIFF)
const base = parseDiff(DIFF).displayRows
const none: Shown = new Map()
const gaps = (rows: ReturnType<typeof withContext>) => rows.flatMap((r) => (r.gap ? [[r.gap.id, r.gap.size, r.gap.from]] : []))

describe("lines around a diff", () => {
  it("says what is left out, also before the file is read", () => {
    expect(gaps(withContext(base, lines, null, none))).toEqual([
      ["37", 36, 1],
      ["77", 33, 44],
      ["end", null, 85],
    ])
    expect(gaps(withContext(base, lines, file, none))).toEqual([
      ["37", 36, 1],
      ["77", 33, 44],
      ["end", 16, 85],
    ])
  })
  it("grows up and down with the right numbers, and never shows a line twice", () => {
    let shown = none
    const gap = (id: string) => withContext(base, lines, file, shown).find((r) => r.gap?.id === id)!.gap!
    shown = reveal(shown, gap("77"), "down")
    let rows = withContext(base, lines, file, shown)
    expect(rows.find((r) => r.newLine === 44)).toMatchObject({ kind: "ctx", oldLine: 44, content: "l44" })
    expect(gaps(rows)[1]).toEqual(["77", 33 - MORE_LINES, 64])
    shown = reveal(shown, gap("77"), "up")
    shown = reveal(shown, gap("end"), "all")
    shown = reveal(shown, gap("37"), "all")
    rows = withContext(base, lines, file, shown)
    expect(gaps(rows)).toEqual([])
    expect(rows.flatMap((r) => r.newLine ?? [])).toEqual(file.map((_, i) => i + 1))
    expect(rows.find((r) => r.newLine === 100)).toMatchObject({ oldLine: 98 })
    expect(new Set(rows.map((r) => r.rowIndex)).size).toBe(rows.length)
  })
  it("stops at changes that belong to another chunk", () => {
    expect(gaps(withContext(base.slice(9), lines, file, none))).toEqual([
      ["77", 33, 44],
      ["end", 16, 85],
    ])
    expect(gaps(withContext(base.slice(0, 9), lines, file, none))).toEqual([
      ["37", 36, 1],
      ["end", 33, 44],
    ])
  })
  it("offers nothing after the end of the file", () => {
    const end = "@@ -98,3 +98,4 @@\n l98\n l99\n+x\n l100"
    expect(gaps(withContext(parseDiff(end).displayRows, diffLines(end), null, none))).toEqual([["98", 97, 1]])
  })
  it("refuses a file the diff is not about", () => {
    expect(linesOf(file.join("\n") + "\n", lines)).toEqual(file)
    expect(linesOf(["new first line", ...file].join("\n"), lines)).toBeNull()
  })
  it("marks what was added in the whole file, without what was removed", () => {
    const parsed = parseDiff(DIFF)
    const rows = fullRows(lines, (r) => parsed.kind[r] === "add", file)
    expect(rows).toHaveLength(100)
    expect(rows.filter((r) => r.kind === "add").map((r) => r.newLine)).toEqual([40, 80, 81])
    expect(rows[39]!.rowIndex).toBe(5)
  })
})
