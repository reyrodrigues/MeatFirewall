import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandRouter, DEDUPE_MS, type CommandOptions } from "./commands.ts"

function setup(blocked = false) {
  let time = 1000
  const options: CommandOptions = { onRequestChanges: vi.fn(), onSettings: vi.fn(), blocked, now: () => time }
  const router = createCommandRouter(() => options)
  const pane = vi.fn()
  const paneListener = (e: KeyboardEvent) => e.metaKey && pane(e.key)
  window.addEventListener("keydown", router.keydown, true)
  window.addEventListener("keydown", paneListener)
  cleanup = () => {
    window.removeEventListener("keydown", router.keydown, true)
    window.removeEventListener("keydown", paneListener)
  }
  const press = (key: string, init: KeyboardEventInit = { metaKey: true }, on: Element = document.body) =>
    on.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }))
  return { router, options, pane, press, later: () => (time += DEDUPE_MS + 1) }
}
let cleanup = () => {}
afterEach(() => cleanup())

describe("one action per key press", () => {
  it("runs ⌘N once whichever of key and menu arrives first", () => {
    const s = setup()
    s.press("n")
    s.router.menu("new-pr")
    expect(s.pane).toHaveBeenCalledTimes(1)
    s.later()
    s.router.menu("new-pr")
    s.press("n")
    expect(s.pane).toHaveBeenCalledTimes(2)
  })

  it("replays a menu pick for the left pane, and lets two quick picks both run", () => {
    const s = setup()
    s.router.menu("find")
    s.router.menu("find")
    expect(s.pane.mock.calls).toEqual([["f"], ["f"]])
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

  it("does nothing to the review window while it is covered", () => {
    const s = setup(true)
    s.press("n")
    s.later()
    s.router.menu("new-pr")
    s.press("m", { metaKey: true, shiftKey: true })
    expect(s.pane).not.toHaveBeenCalled()
    expect(s.options.onRequestChanges).not.toHaveBeenCalled()
  })

  it("leaves Ctrl+F and Ctrl+N in a text field to the field", () => {
    const s = setup()
    const field = document.body.appendChild(document.createElement("textarea"))
    expect(s.press("f", { ctrlKey: true }, field)).toBe(true) // not prevented
    expect(s.press("n", { ctrlKey: true }, field)).toBe(true)
    expect(s.pane).not.toHaveBeenCalled()
    field.remove()
  })

  it("ignores unknown menu ids", () => {
    const s = setup()
    s.router.menu("toString")
    expect(s.pane).not.toHaveBeenCalled()
  })
})
