/** What differs between a Mac and Windows in the window itself. */
export const isWindows = typeof navigator !== "undefined" && /Windows/.test(navigator.userAgent)

/** "This Mac", or "this computer". */
export const COMPUTER = isWindows ? "computer" : "Mac"
/** Where the keys of model hosts are kept: "Stored in …". */
export const KEY_STORE = isWindows ? "protected storage for your Windows account" : "the macOS Keychain"

/** ⌘ on a Mac, where Ctrl+F and the like move the caret in every text field. Ctrl on Windows. */
export function hasCommandKey(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey">, windows = isWindows): boolean {
  return !e.altKey && (windows ? e.ctrlKey && !e.metaKey : e.metaKey && !e.ctrlKey)
}

/** Shortcuts are written as on a Mac: "⇧⌘A" reads "Ctrl+Shift+A" on Windows. */
export function keyLabel(keys: string, windows = isWindows): string {
  if (!windows) return keys
  const held = [/[⌘⌃]/.test(keys) && "Ctrl", keys.includes("⌥") && "Alt", keys.includes("⇧") && "Shift"].filter(Boolean)
  return [...held, keys.replace(/[⌘⌃⌥⇧]/g, "")].join("+")
}
