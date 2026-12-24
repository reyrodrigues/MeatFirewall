import { describe, expect, test } from "bun:test"
import { searchPR, type Brief, type ChatMessage } from "@meatfirewall/shared"

const diff = [
  "diff --git a/x b/x",
  "--- a/x token",
  "+++ b/x token",
  "@@ -10,3 +10,4 @@ token()",
  " the token stays",
  "--- old token",
  "+new Token",
  "+plain",
  " end",
  "\\ No newline at end of file",
  "@@ -40 +41 @@",
  "-a",
  "+last token",
].join("\n")
const search = (query: string, over: Partial<Parameters<typeof searchPR>[0]> = {}) =>
  searchPR({ files: [{ path: "x", diff, chunks: [] }], briefs: [], messages: [], ...over }, query)
const message = (id: string, text: string, createdAt: number, path = "x") => ({ id, path, text, createdAt, role: "user" }) as ChatMessage

describe("searchPR", () => {
  test("finds code lines only, changed ones first, with their row and line number", () => {
    expect(search("TOKEN").hits.map((h) => [h.row, h.line, h.change, h.text])).toEqual([
      // "--- old token" is a removed line, not a file header.
      [5, 11, "del", "-- old token"],
      [6, 11, "add", "new Token"],
      [12, 41, "add", "last token"],
      [4, 10, "same", "the token stays"],
    ])
  })

  test("says which chunk a line is in now", () => {
    const chunks = [{ ranges: [[0, 10]] }, { ranges: [[10, 13]] }] as never
    expect(search("last token", { files: [{ path: "x", diff, chunks }] }).hits[0]).toMatchObject({ chunkIndex: 1, row: 12 })
  })

  test("searches briefs and chat, newest message first, and nothing of files that left the PR", () => {
    const brief = { path: "x", title: "T", what: "", why: "because of Redis", concerns: [], steps: [] } as unknown as Brief
    const { hits } = search("redis", {
      briefs: [brief, { ...brief, path: "gone" }],
      messages: [message("1", "redis?", 1), message("2", "Redis again", 2), message("3", "redis", 3, "gone")],
    })
    expect(hits.map((h) => [h.kind, h.messageId])).toEqual([
      ["brief", undefined],
      ["chat", "2"],
      ["chat", "1"],
    ])
  })

  test("says when there is more than it lists, and takes any text literally", () => {
    const many = ["@@ -0,0 +1,30 @@", ...Array.from({ length: 30 }, () => "+a.b(")].join("\n")
    const r = search("a.b(", { files: [{ path: "x", diff: many, chunks: [] }] })
    expect(r.hits).toHaveLength(6)
    expect(r.more).toBe(true)
    expect(search("   ")).toEqual({ hits: [], more: false })
    expect(search("a+b").hits).toEqual([])
  })

  test("a long line is cut around the match", () => {
    const long = `@@ -0,0 +1 @@\n+${"x".repeat(5000)}needle${"y".repeat(5000)}`
    const text = search("needle", { files: [{ path: "x", diff: long, chunks: [] }] }).hits[0]!.text
    expect(text).toContain("needle")
    expect(text.length).toBeLessThan(170)
  })

  test("stops scanning files after MAX.diff and resolves lazy chunks only for matching files", () => {
    const computed: string[] = []
    const files = Array.from({ length: 15 }, (_, i) => ({
      path: `f${i}.ts`,
      diff:
        i === 0 ? "@@ -0,0 +1 @@\n+nothing here" : ["@@ -0,0 +1,8 @@", ...Array.from({ length: 6 }, (_, k) => `+hit_${i}_${k}`)].join("\n"),
      chunks: () => {
        computed.push(`f${i}.ts`)
        return [{ ranges: [[0, 10]] }] as never
      },
    }))
    const res = searchPR({ files, briefs: [], messages: [] }, "hit_")
    expect(res.hits).toHaveLength(40)
    expect(res.more).toBe(true)
    expect(computed).not.toContain("f0.ts")
    expect(computed.length).toBeLessThanOrEqual(8)
  })
})
