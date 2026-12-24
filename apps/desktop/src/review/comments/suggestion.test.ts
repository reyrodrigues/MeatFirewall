import { expect, it } from "vitest"
import { inCode, suggestionBlock } from "./suggestion.ts"

it("writes a block around the code, with a fence the code cannot close", () => {
  const { text, select } = suggestionBlock("  a\n  b")
  expect(text).toBe("```suggestion\n  a\n  b\n```")
  expect(text.slice(...select)).toBe("  a\n  b")
  expect(suggestionBlock("```js").text).toBe("````suggestion\n```js\n````")
})
it("knows where Enter belongs to the code", () => {
  const text = "why\n```python\nx = 1\n```\ndone"
  const at = (s: string) => inCode(text, text.indexOf(s) + s.length)
  expect([at("why"), at("```python"), at("x = 1"), at("x = 1\n```"), at("done")]).toEqual([false, true, true, false, false])
})
