import { describe, expect, it } from "vitest"
import { createKeyReader } from "./letterKeys.ts"

const press = (key: string, more: object = {}) => ({ key, metaKey: false, ctrlKey: false, repeat: false, ...more })
/** What the last of several presses comes to. */
const type = (keys: string[], read = createKeyReader()) => keys.map((k) => read(press(k))).at(-1)

describe("keys without ⌘", () => {
  it("moves by lines, with a count", () => {
    expect(type(["j"])).toEqual({ do: "diff", move: { to: "lines", by: 1 } })
    expect(type(["1", "0", "k"])).toEqual({ do: "diff", move: { to: "lines", by: -10 } })
    expect(type(["4", "2", "Shift", "G"])).toEqual({ do: "diff", move: { to: "line", line: 42 } })
    expect(type(["G"])).toEqual({ do: "diff", move: { to: "end" } })
    expect(type(["0"])).toBeNull()
  })

  it("reads two-key moves, and forgets a first half nothing follows", () => {
    expect(type(["g", "g"])).toEqual({ do: "diff", move: { to: "start" } })
    expect(type(["]", "c"])).toEqual({ do: "diff", move: { to: "change", by: 1 } })
    expect(type(["[", "["])).toEqual({ do: "review", move: { action: "previous_chunk" } })
    expect(type(["g", "j"])).toBeNull()
    let now = 0
    const read = createKeyReader(() => now)
    read(press("]"))
    now = 5000
    expect(read(press("c"))).toEqual({ do: "comments" })
  })

  it("leaves ⌘ and other keys alone, and Ctrl except for half a screen", () => {
    const read = createKeyReader()
    expect(read(press("j", { metaKey: true }))).toBeNull()
    expect(read(press("n", { ctrlKey: true }))).toBeNull()
    expect(read(press("d", { ctrlKey: true }))).toEqual({ do: "diff", move: { to: "half", by: 1 } })
    for (const key of ["Enter", "Tab", "q", "constructor"]) expect(read(press(key))).toBeNull()
  })

  it("starts and pauses autopilot with the space bar, once however long it is held", () => {
    const read = createKeyReader()
    expect(read(press(" "))).toEqual({ do: "autopilot" })
    expect(read(press(" ", { repeat: true }))).toBe("wait")
    expect(read(press(" ", { shiftKey: true }))).toBeNull()
  })

  it("selects lines with Shift+V, but not with caps lock, where V talks", () => {
    const read = createKeyReader()
    expect(read({ ...press("V"), shiftKey: true })).toEqual({ do: "select" })
    expect(read({ ...press("V"), shiftKey: false })).toBeNull()
    expect(read(press("Escape"))).toEqual({ do: "unselect" })
  })

  it("goes to the chat field with Shift+T and i, and shows the chat with t", () => {
    expect(type(["T"])).toEqual({ do: "ask" })
    expect(type(["i"])).toEqual({ do: "ask" })
    expect(type(["t"])).toEqual({ do: "chat" })
  })

  it("marks a chunk reviewed with r, one for each press", () => {
    const read = createKeyReader()
    expect(read(press("r"))).toEqual({ do: "markChunk" })
    expect(read(press("r", { repeat: true }))).toBe("wait")
  })

  it("opens the search with / and with :", () => {
    expect(type(["/"])).toEqual({ do: "search" })
    expect(type([":"])).toEqual({ do: "search" })
  })

  it("opens the line or the file, once however long it is held", () => {
    const read = createKeyReader()
    expect(read(press("o"))).toEqual({ do: "openLine" })
    expect(read(press("O"))).toEqual({ do: "openFile" })
    expect(read(press("o", { repeat: true }))).toBe("wait")
  })

  it("comments on the line, and goes from comment to comment", () => {
    const read = createKeyReader()
    expect(read(press("a"))).toEqual({ do: "comment" })
    expect(read(press("]"))).toBe("wait")
    expect(read(press("a"))).toEqual({ do: "pin", by: 1 })
    expect(read(press("["))).toBe("wait")
    expect(read(press("a"))).toEqual({ do: "pin", by: -1 })
  })

  it("keeps scrolling while a key is held, but does not race through files", () => {
    const read = createKeyReader()
    expect(read(press("j", { repeat: true }))).toMatchObject({ do: "diff" })
    expect(read(press("J", { repeat: true }))).toBe("wait")
  })
})
