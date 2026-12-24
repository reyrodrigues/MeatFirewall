import { expect, test } from "vitest"
import { hasCommandKey, keyLabel } from "./platform.ts"

test("shortcuts are named as the system names them", () => {
  for (const [mac, windows] of [
    ["⌘K", "Ctrl+K"],
    ["⇧⌘A", "Ctrl+Shift+A"],
    ["⌘⇧M", "Ctrl+Shift+M"],
    ["⌃d", "Ctrl+d"],
    ["⌘,", "Ctrl+,"],
    ["gg", "gg"],
    ["J", "J"],
  ] as const) {
    expect(keyLabel(mac, true)).toBe(windows)
    expect(keyLabel(mac, false)).toBe(mac)
  }
})

test("only the system's own command key counts, and never with Alt, which types characters", () => {
  const press = (held: string) => ({ metaKey: held.includes("m"), ctrlKey: held.includes("c"), altKey: held.includes("a") })
  for (const [held, mac, windows] of [
    ["m", true, false],
    ["c", false, true],
    ["mc", false, false],
    ["ca", false, false],
    ["ma", false, false],
    ["", false, false],
  ] as const) {
    expect([held, hasCommandKey(press(held), false), hasCommandKey(press(held), true)]).toEqual([held, mac, windows])
  }
})
