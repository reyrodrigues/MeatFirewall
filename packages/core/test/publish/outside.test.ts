/** Comments on lines that the diff leaves out: posted through the nearest line that is in it. */
import "./setup.ts"
import { expect, test } from "bun:test"
import { diffLines, fileLines, nearestLine } from "@meatfirewall/shared"
import { suggestionsAsDiff } from "../../src/publish/outside.ts"
import { FAKE } from "../../../../fixtures/5A/secrets.ts"
import { HEAD, World } from "./fakes.ts"

const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -19,2 +19,3 @@",
  " line 19",
  "+line 20",
  " line 21",
].join("\n")

function world(login = "reviewer"): World {
  const w = new World()
  w.github.login = login
  w.addFile("src/a.ts")
  w.github.diff["src/a.ts"] = DIFF
  w.github.texts["src/a.ts"] = `${text.join("\n")}\n`
  w.verdict("src/a.ts", "approved")
  return w
}
const LINK = (lines: string) => `https://github.com/acme/app/blob/${HEAD}/src/a.ts#${lines}`

test("the nearest line of the diff, and none of a file that is another one", () => {
  const diff = diffLines(DIFF)
  expect(nearestLine(diff, { line: 7, startLine: 5 })?.line).toBe(19)
  expect(nearestLine(diff, { line: 28 })?.line).toBe(21)
  // Partly in the diff: its last line that is.
  expect(nearestLine(diff, { line: 20, startLine: 15 })?.line).toBe(20)
  expect(nearestLine([], { line: 1 })).toBeUndefined()
  expect(
    fileLines(text.join("\n"), diff)!
      .filter((l) => l.row >= 0)
      .map((l) => l.line),
  ).toEqual([19, 20, 21])
  expect(fileLines("something\nelse", diff)).toBeNull()
})

test("a suggestion is shown as a diff, never as one that would replace another line", () => {
  expect(suggestionsAsDiff("Shorter:\n\n```suggestion\na\nB\nd\n```\nOk?", "a\nb\nc\nd")).toBe(
    "Shorter:\n\n```diff\n a\n-b\n-c\n+B\n d\n```\nOk?",
  )
  expect(suggestionsAsDiff("```suggestion\n```", "gone")).toBe("```diff\n-gone\n```")
  expect(suggestionsAsDiff("````suggestion\n```\n````", "x")).toBe("````diff\n-x\n+```\n````")
  expect(suggestionsAsDiff("```suggestion\na\na\n```", "a")).toBe("```diff\n a\n+a\n```")
  expect(suggestionsAsDiff("```python\na\n```", "a")).toBe("```python\na\n```")
})

test("a review posts it on that line, with a link to the lines it is about", async () => {
  const w = world()
  w.comment("src/a.ts", 7, "line 5\nline 6\nline 7", "Merge these:\n\n```suggestion\nline 5\nline 67\n```", { startLine: 5 })
  const plan = await w.planned()
  await w.publish.submitReview(plan)
  expect(w.github.reviews[0]!.comments).toEqual([
    {
      path: "src/a.ts",
      side: "new",
      line: 19,
      body: `About lines 5 to 7, outside this diff:\n${LINK("L5-L7")}\n\nMerge these:\n\n\`\`\`diff\n line 5\n-line 6\n-line 7\n+line 67\n\`\`\``,
    },
  ])
  expect(w.store.lineComments[0]!.sentBody).toContain("outside this diff")
})

test("lines that moved are found again, and code that is gone goes into the text of the review", async () => {
  const w = world()
  w.comment("src/a.ts", 3, "line 28", "Moved")
  w.comment("src/a.ts", 4, "was here once", "Gone")
  const { comments, body } = await w.publish.plan({ prId: "acme-app-7" })
  expect(comments).toMatchObject([
    { line: 21, about: { line: 28 }, placed: true },
    { line: 4, placed: false },
  ])
  expect(body).toContain("line 4: Gone")
  expect(body).not.toContain("Moved")
  expect(w.github.reads).toEqual(["src/a.ts"])
})

test("nothing is read while all comments are in the diff, and secrets stay out", async () => {
  const w = world()
  w.comment("src/a.ts", 20, "line 20", "Here")
  await w.publish.plan({ prId: "acme-app-7" })
  expect(w.github.reads).toEqual([])
  w.comment("src/a.ts", 2, "line 2", `\`\`\`suggestion\n${FAKE.github}\n\`\`\``)
  const plan = await w.publish.plan({ prId: "acme-app-7" })
  expect(plan.secrets).toHaveLength(1)
  expect(JSON.stringify(plan.comments)).not.toContain(FAKE.github)
})

test("the author's go out the same way, once", async () => {
  const w = world("author")
  w.brief("src/a.ts")
  w.comment("src/a.ts", 2, "line 2", "Look here first")
  const { result } = await w.previewAndPublish()
  expect(result).toMatchObject({ posted: 1 })
  expect(w.github.reviews[0]!.comments).toMatchObject([
    { line: 19, body: `About line 2, outside this diff:\n${LINK("L2")}\n\nLook here first` },
  ])
})
