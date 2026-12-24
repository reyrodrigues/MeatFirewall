/**
 * Menu items and keyboard shortcuts, one action per key press. A native menu accelerator and
 * the webview's keydown can both arrive for one press; whichever comes second is dropped.
 * LeftPane's own ⌘N/⌘F listeners are switched off (`shortcuts={false}`).
 */
import { listen } from "@tauri-apps/api/event"
import { useEffect, useRef } from "react"
import { hasCommandKey } from "../platform.ts"
import { isTauri } from "./client.ts"
import { zoom, type ZoomStep } from "./zoom.ts"

export type Command =
  | "new-pr"
  | "find"
  | "search"
  | "approve"
  | "request-changes"
  | "settings"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "toggle-files"
  | "toggle-brief"
  | "back"
export const MENU_EVENT = "menu://command"
/** A key press and the menu event it also caused arrive well inside this. */
export const DEDUPE_MS = 400

const KEYS: Record<Command, { key: string; shift?: boolean; also?: string }> = {
  "new-pr": { key: "n", shift: false },
  find: { key: "f", shift: false },
  search: { key: "k", shift: false },
  approve: { key: "a", shift: true },
  "request-changes": { key: "m", shift: true },
  settings: { key: ",", shift: false },
  // With Shift too: "+" needs it on most keyboards.
  "zoom-in": { key: "=", also: "+" },
  "zoom-out": { key: "-", also: "_" },
  "zoom-reset": { key: "0" },
  "toggle-files": { key: "b", shift: false },
  "toggle-brief": { key: "b", shift: true },
  back: { key: "[", shift: false },
}

export function commandFor(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): Command | null {
  if (!hasCommandKey(e)) return null
  const key = e.key.toLowerCase()
  return (
    (Object.keys(KEYS) as Command[]).find(
      (c) => (KEYS[c].key === key || KEYS[c].also === key) && (KEYS[c].shift ?? e.shiftKey) === e.shiftKey,
    ) ?? null
  )
}

export interface CommandOptions {
  onNewPr(): void
  onFind(): void
  /** Opens the search, or closes it when it is already open. */
  onSearch(): void
  onApprove(): void
  onRequestChanges(): void
  onSettings(): void
  /** Hides a side panel, or shows it again. */
  onTogglePanel(panel: "files" | "brief"): void
  /** Back to where the person was before the last jump. */
  onBack(): void
  /** True while a dialog or screen covers the review window: only ⌘, and zooming still work. */
  blocked: boolean
  /** The search is open: ⌘K closes it, and nothing else happens behind it. */
  searching?: boolean
  now?: () => number
}

export function createCommandRouter(options: () => CommandOptions) {
  const seen = new Map<Command, { at: number; source: "key" | "menu" }>()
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
    const o = options()
    if (command === "settings") return o.onSettings()
    if (command.startsWith("zoom-")) return zoom(command.slice(5) as ZoomStep)
    if (o.blocked) return
    if (command === "search") return o.onSearch()
    if (o.searching) return
    if (command === "new-pr") return o.onNewPr()
    if (command === "find") return o.onFind()
    if (command === "toggle-files") return o.onTogglePanel("files")
    if (command === "toggle-brief") return o.onTogglePanel("brief")
    if (command === "back") return o.onBack()
    if (command === "approve") return o.onApprove()
    o.onRequestChanges()
  }

  return {
    menu(command: string) {
      if (!Object.hasOwn(KEYS, command)) return
      if (!duplicate(command as Command, "menu")) run(command as Command)
    },
    keydown(e: KeyboardEvent) {
      const command = commandFor(e)
      if (!command) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat && !duplicate(command, "key")) run(command)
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
      if (import.meta.env.DEV) window.removeEventListener("mf:menu", dev)
      void off?.then((stop) => stop())
    }
  }, [])
}
