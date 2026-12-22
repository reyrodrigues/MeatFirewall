import { describe, expect, test } from "bun:test"
import { countHiddenUnicode, hasHiddenUnicode, markHiddenUnicode, splitHiddenUnicode } from "@meatfirewall/shared"
import { numberedRows } from "../../src/review/prompts.ts"

describe("Trojan Source / hidden Unicode detection", () => {
  test("detects and visibly marks bidi overrides and zero-width characters", () => {
    const trojan = `const role = "user"; /*\u202E } /* admin */`
    expect(hasHiddenUnicode(trojan)).toBe(true)
    expect(countHiddenUnicode(trojan)).toEqual({ bidi: 1, invisible: 0, total: 1 })
    expect(markHiddenUnicode(trojan)).toBe(`const role = "user"; /*⟦U+202E⟧ } /* admin */`)

    const zw = `const a\u200Bb = 1`
    expect(countHiddenUnicode(zw)).toEqual({ bidi: 0, invisible: 1, total: 1 })
    expect(markHiddenUnicode(zw)).toBe(`const a⟦U+200B⟧b = 1`)
    expect(splitHiddenUnicode(zw)).toEqual([
      { text: "const a", hidden: false },
      { text: "⟦U+200B⟧", hidden: true },
      { text: "b = 1", hidden: false },
    ])
  })

  test("marks hidden Unicode in diff lines sent to the model prompt", () => {
    const { text } = numberedRows([`+const role = "user"; /*\u202E } */`], [0])
    expect(text).toContain("⟦U+202E⟧")
    expect(text).not.toContain("\u202E")
  })

  test("leaves ordinary ASCII and normal Unicode untouched", () => {
    const plain = `const greeting = "héllo 世界 — ✓"`
    expect(hasHiddenUnicode(plain)).toBe(false)
    expect(countHiddenUnicode(plain)).toEqual({ bidi: 0, invisible: 0, total: 0 })
    expect(markHiddenUnicode(plain)).toBe(plain)
  })
})
