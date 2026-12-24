import type { FileRow } from "@meatfirewall/shared"
import { describe, expect, it } from "vitest"
import { destination, nextUnwalked, parseCommand, type MoveContext } from "./moves.ts"

const row = (path: string, over: Partial<FileRow> = {}) =>
  ({ path, lowTouch: false, pureRename: false, verdict: null, verdictStale: false, ...over }) as FileRow
const files = [row("src/a.ts"), row("src/b.ts"), row("lib/b.ts"), row("src/Big.ts", { large: true }), row("moved.ts", { pureRename: true })]
const at = (path: string, over: Partial<MoveContext> = {}): MoveContext => ({
  files,
  order: files.map((f) => f.path),
  path,
  chunk: undefined,
  chunkCount: 0,
  previous: null,
  ...over,
})

describe("parseCommand", () => {
  it.each([
    ["skip", "next_file"],
    ["Skip this file.", "next_file"],
    ["can you skip the current file?", "next_file"],
    ["next", "next"],
    ["next please", "next"],
    ["OK, next chunk!", "next_chunk"],
    ["show me the next chunk", "next_chunk"],
    ["skip this chunk", "next"],
    ["go to the previous file", "previous_file"],
    ["go back", "back"],
    ["next step", "next_step"],
    ["pause", "pause"],
    ["resume autopilot", "play"],
  ])("%s", (text, action) => expect(parseCommand(text, files)).toEqual({ action }))

  it("finds chunks by number and files by name", () => {
    expect(parseCommand("chunk 3", files)).toEqual({ action: "open_chunk", chunkIndex: 2 })
    expect(parseCommand("open big.ts", files)).toEqual({ action: "open_file", path: "src/Big.ts" })
    expect(parseCommand("go to `src/b.ts`", files)).toEqual({ action: "open_file", path: "src/b.ts" })
  })

  it.each([
    "why did it skip the file?",
    "next, explain the retry",
    "continue",
    "go on",
    "skip this file and explain the next one",
    "open b.ts",
    "show me why",
    "stop",
    "approve",
    "does chunk 3 handle this?",
  ])("leaves %j to the model", (text) => expect(parseCommand(text, files)).toBeNull())
})

describe("nextUnwalked", () => {
  it("opens what autopilot leaves to the person, but not what the model found nothing in", () => {
    const rest = [
      row("a.ts", { hasDiff: true, reviewed: true }),
      row("imports.ts", { lowTouch: true, skipped: true, hasDiff: true }),
      row("bun.lock", { lowTouch: true, hasDiff: true }),
    ]
    expect(
      nextUnwalked(
        rest,
        rest.map((f) => f.path),
        "a.ts",
      ),
    ).toBe("bun.lock")
    expect(nextUnwalked(rest.slice(0, 2), ["a.ts", "imports.ts"], "a.ts")).toBeNull()
  })
})

describe("destination", () => {
  it("skips to the next undecided file, past renames, and wraps around", () => {
    expect(destination({ action: "next_file" }, at("src/a.ts"))).toEqual({ path: "src/b.ts" })
    expect(destination({ action: "next_file" }, at("src/Big.ts"))).toEqual({ path: "src/a.ts" })
    const one = [row("only.ts")]
    expect(destination({ action: "next_file" }, at("only.ts", { files: one, order: ["only.ts"] }))).toMatch(/No other file/)
  })
  it("walks chunks, then files", () => {
    const big = (chunk: number) => at("src/Big.ts", { chunk, chunkCount: 3 })
    expect(destination({ action: "next" }, big(0))).toEqual({ path: "src/Big.ts", chunk: 1 })
    expect(destination({ action: "next" }, big(2))).toEqual({ path: "src/a.ts" })
    expect(destination({ action: "next_chunk" }, big(2))).toMatch(/last chunk/)
    expect(destination({ action: "previous_chunk" }, big(0))).toMatch(/first chunk/)
    expect(destination({ action: "open_chunk", chunkIndex: 7 }, big(0))).toMatch(/has 3 chunks/)
    expect(destination({ action: "next_chunk" }, at("src/a.ts"))).toMatch(/not split/)
  })
  it("goes back only to a file that is still there", () => {
    expect(destination({ action: "back" }, at("src/a.ts", { previous: { path: "src/Big.ts", chunk: 2 } }))).toEqual({
      path: "src/Big.ts",
      chunk: 2,
    })
    expect(destination({ action: "back" }, at("src/a.ts", { previous: { path: "gone.ts" } }))).toMatch(/nowhere/)
  })
})
