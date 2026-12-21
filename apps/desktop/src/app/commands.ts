/**
 * Menu items and keyboard shortcuts, one action per key press.
 *
 * ⌘N and ⌘F are handled by LeftPane's own window listener, so a menu pick is replayed as that
 * key, and dropped when the key itself has just arrived. ⌘⇧M and ⌘, are handled here.
 */
import { listen } from "@tauri-apps/api/event"
import { useEffect, useRef } from "react"
import { isTauri } from "./client.ts"
import { isTextEntry } from "./textEntry.ts"

export type Command = "new-pr" | "find" | "request-changes" | "settings"
export const MENU_EVENT = "menu://command"
/** A key press and the menu event it also caused arrive well inside this. */
export const DEDUPE_MS = 400

const KEYS: Record<Command, { key: string; shift: boolean }> = {
  "new-pr": { key: "n", shift: false },
  find: { key: "f", shift: false },
  "request-changes": { key: "m", shift: true },
  settings: { key: ",", shift: false },
}
const HANDLED_BY_LEFT_PANE: ReadonlyArray<Command> = ["new-pr", "find"]

export function commandFor(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): Command | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return null
  const key = e.key.toLowerCase()
  return (Object.keys(KEYS) as Command[]).find((c) => KEYS[c].key === key && KEYS[c].shift === e.shiftKey) ?? null
}

export interface CommandOptions {
  onRequestChanges(): void
  onSettings(): void
  /** True while a dialog or screen covers the review window: ⌘N, ⌘F and ⌘⇧M do nothing. */
  blocked: boolean
  /** Runs before ⌘N, ⌘F reach the left pane. */
  now?: () => number
}

export function createCommandRouter(options: () => CommandOptions) {
  const seen = new Map<Command, { at: number; source: "key" | "menu" }>()
  let replaying = false
  const now = () => options().now?.() ?? Date.now()

  /** True when the other source already ran this command for the same press. */
  const duplicate = (command: Command, source: "key" | "menu") => {
    const last = seen.get(command)
    const at = now()
    if (last && last.source !== source && at - last.at < DEDUPE_MS) {
      seen.delete(command)
      return true
    }
    seen.set(command, { at, source })
    return false
  }

  const run = (command: Command) => {
    if (command === "settings") return options().onSettings()
    if (options().blocked) return
    if (command === "request-changes") return options().onRequestChanges()
    replaying = true
    try {
      const { key, shift } = KEYS[command]
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: shift, metaKey: true, bubbles: true, cancelable: true }))
    } finally {
      replaying = false
    }
  }

  return {
    menu(command: string) {
      if (!Object.hasOwn(KEYS, command)) return
      if (!duplicate(command as Command, "menu")) run(command as Command)
    },
    /** Capture-phase keydown: runs before any pane's listener. */
    keydown(e: KeyboardEvent) {
      if (replaying) return
      const command = commandFor(e)
      if (!command) return
      // Ctrl+F and Ctrl+N move the caret in a macOS text field: leave them to it.
      if (e.ctrlKey && !e.metaKey && isTextEntry(e.target)) return e.stopPropagation()
      const paneHandles = HANDLED_BY_LEFT_PANE.includes(command)
      if (duplicate(command, "key") || (paneHandles && options().blocked)) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (paneHandles) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) run(command)
    },
  }
}

export function useCommands(options: CommandOptions): void {
  const latest = useRef(options)
  latest.current = options
  useEffect(() => {
    const router = createCommandRouter(() => latest.current)
    window.addEventListener("keydown", router.keydown, true)
    const off = isTauri() ? listen<unknown>(MENU_EVENT, (e) => typeof e.payload === "string" && router.menu(e.payload)) : null
    // Development and tests: stand in for the native menu.
    const dev = (e: Event) => router.menu((e as CustomEvent<string>).detail)
    if (import.meta.env.DEV) window.addEventListener("mf:menu", dev)
    return () => {
      window.removeEventListener("keydown", router.keydown, true)
      window.removeEventListener("mf:menu", dev)
      void off?.then((stop) => stop())
    }
  }, [])
}
