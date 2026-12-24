import type { BlameRange, DiffLine } from "@meatfirewall/shared"
import { describe, expect, it } from "vitest"
import { age, commitsOf, nameLines } from "./blame.ts"

const at = (side: "old" | "new", line: number): DiffLine => ({ row: 0, side, line, other: 0, text: "" })
const range = (start: number, end: number, sha: string, when: number): BlameRange => ({
  start,
  end,
  sha,
  at: when,
  url: "",
  title: "",
  author: "",
})

describe("blame", () => {
  it("names the lines as the file has them now, and removed ones only on their own", () => {
    expect(nameLines([at("new", 12)])).toBe("Line 12")
    expect(nameLines([at("old", 3), at("new", 12), at("new", 14)])).toBe("Lines 12–14")
    expect(nameLines([at("old", 3), at("old", 4)])).toBe("Removed lines 3–4")
  })

  it("lists each commit once, latest first, and reads each side by its own numbers", () => {
    const blame = { new: [range(1, 5, "a", 10), range(6, 9, "b", 30), range(10, 12, "a", 10)], old: [range(1, 9, "c", 20)] }
    expect(commitsOf([at("new", 5), at("new", 6), at("new", 10), at("old", 2)], blame).map((c) => c.sha)).toEqual(["b", "c", "a"])
    expect(commitsOf([at("new", 99)], blame)).toEqual([])
  })

  it("says how long ago", () => {
    const day = 86_400_000
    const now = 1000 * day
    expect([0, 1, 12, 90, 800].map((d) => age(now - d * day, now))).toEqual([
      "today",
      "yesterday",
      "12 days ago",
      "3 months ago",
      "2 years ago",
    ])
  })
})
