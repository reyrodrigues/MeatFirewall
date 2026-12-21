import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandRouter, DEDUPE_MS, type CommandOptions } from "./commands.ts"

function setup(blocked = false) {
  let time = 1000
  const options: CommandOptions = { onNewPr: vi.fn(), onFind: vi.fn(), onRequestChanges: vi.fn(), onSettings: vi.fn(), blocked, now: () => time }
  const router = createCommandRouter(() => options)
  window.addEventListener("keydown", router.keydown, true)
  cleanup = () => window.removeEventListener("keydown", router.keydown, true)
  const press = (key: string, init: KeyboardEventInit = { metaKey: true }) =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))
  return { router, options, press, later: () => (time += DEDUPE_MS + 1) }
}
let cleanup = () => {}
afterEach(() => cleanup())

describe("one action per key press", () => {
  it("runs ⌘N once whichever of key and menu arrives first", () => {
    const s = setup()
    s.press("n")
    s.router.menu("new-pr")
    expect(s.options.onNewPr).toHaveBeenCalledTimes(1)
    s.later()
    s.router.menu("new-pr")
    s.press("n")
    expect(s.options.onNewPr).toHaveBeenCalledTimes(2)
  })

  it("lets two quick menu picks both run", () => {
    const s = setup()
    s.router.menu("find")
    s.router.menu("find")
    expect(s.options.onFind).toHaveBeenCalledTimes(2)
  })

  it("runs ⌘⇧M and ⌘, once", () => {
    const s = setup()
    s.press("m", { metaKey: true, shiftKey: true })
    s.router.menu("request-changes")
    s.press(",")
    s.router.menu("settings")
    expect(s.options.onRequestChanges).toHaveBeenCalledTimes(1)
    expect(s.options.onSettings).toHaveBeenCalledTimes(1)
  })

  it("while the window is covered, only settings opens", () => {
    const s = setup(true)
    s.press("n")
    s.press("f")
    s.router.menu("request-changes")
    s.press(",")
    expect(s.options.onNewPr).not.toHaveBeenCalled()
    expect(s.options.onFind).not.toHaveBeenCalled()
    expect(s.options.onRequestChanges).not.toHaveBeenCalled()
    expect(s.options.onSettings).toHaveBeenCalledTimes(1)
  })

  it("leaves Ctrl+F and Ctrl+N alone, and ignores unknown menu ids", () => {
    const s = setup()
    expect(s.press("f", { ctrlKey: true })).toBe(true) // not prevented
    expect(s.press("n", { ctrlKey: true })).toBe(true)
    s.router.menu("toString")
    expect(s.options.onNewPr).not.toHaveBeenCalled()
    expect(s.options.onFind).not.toHaveBeenCalled()
  })
})
