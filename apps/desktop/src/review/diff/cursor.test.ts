import { expect, it } from "vitest"
import { moveFrom } from "./cursor"
import { parseDiff } from "./parseDiff"

const rows = parseDiff(
  [
    "--- a/x",
    "+++ b/x",
    "@@ -1,4 +1,4 @@",
    " one",
    "-two",
    "+TWO",
    " three",
    " four",
    "@@ -20,2 +20,3 @@",
    " twenty",
    "+new",
    " end",
    "",
  ].join("\n"),
).displayRows
const text = (i: number) => rows[i]!.content

it("goes from change to change and stays at the last one", () => {
  const first = moveFrom(rows, 0, { to: "change", by: 1 }, 10)
  expect(text(first)).toBe("two")
  const second = moveFrom(rows, first, { to: "change", by: 1 }, 10)
  expect(text(second)).toBe("new")
  expect(moveFrom(rows, second, { to: "change", by: 1 }, 10)).toBe(second)
  expect(moveFrom(rows, second, { to: "change", by: -1 }, 10)).toBe(first)
})

it("finds a line by its new number, or the next one the diff shows", () => {
  expect(text(moveFrom(rows, 0, { to: "line", line: 3 }, 10))).toBe("three")
  expect(text(moveFrom(rows, 0, { to: "line", line: 10 }, 10))).toBe("twenty")
  expect(text(moveFrom(rows, 0, { to: "line", line: 999 }, 10))).toBe("end")
})

it("stops at both ends", () => {
  expect(moveFrom(rows, 1, { to: "lines", by: -9 }, 10)).toBe(0)
  expect(moveFrom(rows, 1, { to: "half", by: 1 }, 100)).toBe(rows.length - 1)
})
