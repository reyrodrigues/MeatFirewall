import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandRouter, DEDUPE_MS, type CommandOptions } from "./commands.ts"
import { currentZoom, nextZoom } from "./zoom.ts"

function setup(blocked = false) {
  let time = 1000
  const options: CommandOptions = {
    onTogglePanel: vi.fn(),
    onBack: vi.fn(),
    onNewPr: vi.fn(),
    onFind: vi.fn(),
    onSearch: vi.fn(),
    onApprove: vi.fn(),
    onRequestChanges: vi.fn(),
    onSettings: vi.fn(),
    blocked,
    now: () => time,
  }
  const router = createCommandRouter(() => options)
  window.addEventListener("keydown", router.keydown, true)
  cleanup = () => window.removeEventListener("keydown", router.keydown, true)
  const press = (key: string, init: KeyboardEventInit = { metaKey: true }) =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))
  return { router, options, press, later: () => (time += DEDUPE_MS + 1) }
}
let cleanup = () => {}
afterEach(() => cleanup())

describe("zoom", () => {
  it("works behind a dialog, with or without Shift, and stops at the ends", () => {
    localStorage.clear()
    const s = setup(true)
    s.press("+", { metaKey: true, shiftKey: true })
    expect(currentZoom()).toBe(1.1)
    s.router.menu("zoom-in")
    expect(currentZoom()).toBe(1.1)
    s.later()
    s.press("-")
    s.press("-")
    expect(currentZoom()).toBe(0.9)
    s.press("0")
    expect(currentZoom()).toBe(1)
    expect(nextZoom(2.5, "in")).toBe(2.5)
    expect(nextZoom(0.8, "out")).toBe(0.8)
  })
})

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

  it("runs ⇧⌘A once, not while held, and not for ⌘A or behind a dialog", () => {
    const s = setup()
    s.press("a")
    expect(s.options.onApprove).not.toHaveBeenCalled()
    s.press("a", { metaKey: true, shiftKey: true })
    s.router.menu("approve")
    s.press("a", { metaKey: true, shiftKey: true, repeat: true })
    expect(s.options.onApprove).toHaveBeenCalledTimes(1)
    s.options.blocked = true
    s.later()
    s.press("a", { metaKey: true, shiftKey: true })
    expect(s.options.onApprove).toHaveBeenCalledTimes(1)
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
