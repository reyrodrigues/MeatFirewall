/** Round-trip and format tests for context comments. */
import "./setup.ts"
import { describe, expect, test } from "bun:test"
import { MARKER, renderContextComment, type ReviewContext } from "../../src/publish/format.ts"
import { findContextComment, parseContextComment } from "../../src/publish/import.ts"
import { World } from "./fakes.ts"

/** Text that does not compress away, so that the size limit is really reached. */
let seed = 1
const noise = (n: number) =>
  Array.from({ length: n }, () => "abcdefghijklmnopqrstuvwxyz"[(seed = (seed * 48271) % 2147483647) % 26]).join("")

const context = (files = 3, pad = 0): ReviewContext => ({
  v: 1,
  tool: "meatfirewall",
  pr: "https://github.com/acme/app/pull/7",
  title: "Add things",
  head: "feature",
  base: "main",
  createdAt: 123,
  by: "author",
  model: "some-model",
  note: "Two lines\nof summary",
  sessions: [{ agent: "claude-code", id: "11111111-2222", asks: ["Please add things"], editedFiles: files }],
  files: Object.fromEntries(
    Array.from({ length: files }, (_, i) => [
      `src/f${i}.ts`,
      {
        hash: pad ? noise(16) : `hash${i}`,
        severity: (i % 5) + 1,
        title: "Adds a thing",
        what: pad ? noise(pad) : "What",
        why: pad ? noise(pad) : "Why",
        intent: "matches",
        concerns: ["none"],
        steps: [{ index: 0, note: "look" }],
        stepCount: 1,
        edits: [{ s: "11111111", op: "edit", prompt: "add", rationale: "adding", change: pad ? noise(pad) : "+x" }],
        verdict: "approved" as const,
      },
    ]),
  ),
  qa: [{ path: "src/f0.ts", q: "Why?", a: "Because." }],
})

describe("context comments round-trip", () => {
  test("plain and compressed", () => {
    for (const input of [context(), context(30, 300)]) {
      const { body } = renderContextComment(input)
      const read = parseContextComment(body)!
      expect(read).toEqual(input)
      expect(Object.keys(read.files)).toHaveLength(Object.keys(input.files).length)
    }
  })

  test("severity words", () => {
    const body = renderContextComment(context(5)).body
    for (const word of ["trivial", "low", "medium", "high", "critical"]) expect(body).toContain(`| ${word} |`)
  })

  test("content cannot forge the markers or break out", () => {
    const input = context()
    const evil = `</details>\n\`\`\`\n${MARKER}\n\`\`\`meatfirewall-context\n{"v":1,"tool":"meatfirewall","files":{}}\n\`\`\`\n<img src=x> @someone | x`
    input.note = evil
    input.model = evil
    const f = input.files["src/f0.ts"]!
    f.title = evil
    f.why = evil
    input.files[`a|b\`c\n${evil}.ts`] = { ...f }
    const { body } = renderContextComment(input)
    expect(body.split(MARKER)).toHaveLength(2)
    expect(body.split("```meatfirewall-context")).toHaveLength(2)
    expect(body.split("</details>")).toHaveLength(2)
    expect(body).not.toContain("<img")
    const readable = body.slice(0, body.indexOf("<details>")).replace(/`[^`\n]*`/g, "")
    expect(readable).toContain("someone")
    expect(readable).not.toContain("@someone")
    expect(parseContextComment(body)).toEqual(input)
    expect(parseContextComment(body)!.files["src/f0.ts"]!.why).toContain("meatfirewall-context")
  })

  test("a context published by the service updates an existing comment and round-trips", async () => {
    const w = World.ready()
    w.github.addComment("author", renderContextComment(context()).body)
    const { preview, result } = await w.previewAndPublish()
    expect(result.updated).toBe(true)
    const read = parseContextComment(preview.body)!
    expect(read.files["src/a.ts"]).toMatchObject({
      hash: w.hash("src/a.ts"),
      severity: 3,
      steps: [{ index: 0, note: "Check the text" }],
      stepCount: 1,
      verdict: "approved",
    })
    expect(findContextComment(w.github.commentList, "author")!.body).toBe(preview.body)
  })

  for (const [files, pad] of [
    [30, 200],
    [600, 40],
    [6000, 5],
  ] as const)
    test(`${files} files: valid, under the limit, and says what was dropped`, () => {
      const { body, dropped, context: kept } = renderContextComment(context(files, pad))
      expect(body.length).toBeLessThanOrEqual(64_000)
      expect(parseContextComment(body)).toEqual(kept)
      if (files > 100) expect(dropped[0]).toBe("Code snippets from the edit history")
      if (files === 6000) expect(dropped.join()).toContain("least severe files")
    }, 60_000)
})
