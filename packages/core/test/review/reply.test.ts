import { expect, test } from "bun:test"
import { parseReply, stepsReply } from "../../src/review/reply.ts"

const concerns = (list: unknown[]) => {
  const r = parseReply(
    JSON.stringify({ severity: 3, title: "t", what: "w", why: "y", intent: "matches", concerns: list, sessions: [], steps: [] }),
    stepsReply,
  )
  return r.ok ? r.data.concerns : r.problem
}

test("nits and guesses are left out, and what remains keeps its place", () => {
  expect(
    concerns([
      { text: "Name it better", kind: "nit", confidence: 99, rows: [[1, 1]] },
      { text: "May fail if the caller passes null", kind: "bug", confidence: 50, rows: [[2, 2]] },
      { text: "Drops the last item", kind: "bug", confidence: 90, rows: [[3, 4]] },
      { text: "Is the old table still read?", kind: "question", confidence: 70 },
    ]),
  ).toEqual([
    { text: "Drops the last item", rows: [[3, 4]] },
    { text: "Is the old table still read?", rows: [] },
  ])
})
test("a model that does not weigh its concerns loses none", () => {
  expect(concerns(["Plain words", { text: "No weight", rows: [] }, { text: "Odd weight", kind: 3, confidence: "high" }])).toHaveLength(3)
})
