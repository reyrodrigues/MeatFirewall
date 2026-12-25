/**
 * The keys without ⌘, after vim. They only work while nobody is typing and nothing is open on top,
 * and Settings can switch them off (WCAG 2.1.4). None of them sends anything, and only n
 * records a verdict: past the last step of a brief it approves the file.
 */
import type { ReviewMove } from "@meatfirewall/shared"
import { useEffect, useRef } from "react"
import type { DiffMove } from "../review/diff/index.ts"
import { isTextEntry } from "./textEntry.ts"

export type LetterAction =
  | { do: "diff"; move: DiffMove }
  | { do: "review"; move: ReviewMove }
  | {
      do:
        | "autopilot"
        | "ask"
        | "brief"
        | "comments"
        | "chat"
        | "comment"
        | "markChunk"
        | "more"
        | "fullFile"
        | "openLine"
        | "openFile"
        | "select"
        | "unselect"
        | "search"
        | "help"
    }
  | { do: "pin"; by: 1 | -1 }

type Press = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "repeat"> & { shiftKey?: boolean }

const diff = (move: DiffMove): LetterAction => ({ do: "diff", move })
const review = (action: ReviewMove["action"]): LetterAction => ({ do: "review", move: { action } })

const SINGLE: Record<string, LetterAction> = {
  h: diff({ to: "sideways", by: -1 }),
  l: diff({ to: "sideways", by: 1 }),
  J: review("next_file"),
  K: review("previous_file"),
  n: review("next_step"),
  N: review("previous_step"),
  " ": { do: "autopilot" },
  p: { do: "autopilot" },
  a: { do: "comment" },
  r: { do: "markChunk" },
  e: { do: "more" },
  f: { do: "fullFile" },
  o: { do: "openLine" },
  O: { do: "openFile" },
  V: { do: "select" },
  Escape: { do: "unselect" },
  i: { do: "ask" },
  T: { do: "ask" },
  b: { do: "brief" },
  c: { do: "comments" },
  t: { do: "chat" },
  "/": { do: "search" },
  // Where vim takes a command.
  ":": { do: "search" },
  "?": { do: "help" },
}
const DOUBLE: Record<string, LetterAction> = {
  gg: diff({ to: "start" }),
  "]c": diff({ to: "change", by: 1 }),
  "[c": diff({ to: "change", by: -1 }),
  "]a": { do: "pin", by: 1 },
  "[a": { do: "pin", by: -1 },
  "]]": review("next_chunk"),
  "[[": review("previous_chunk"),
}
const PREFIX_MS = 2000
const MAX_COUNT = 99_999

/** Reads one press after another. "wait" is the first half of something, null is not one of ours. */
export function createKeyReader(now: () => number = Date.now) {
  let held = ""
  let heldAt = 0
  const hold = (keys: string) => {
    held = keys
    heldAt = now()
    return "wait" as const
  }
  return (e: Press): LetterAction | "wait" | null => {
    // Shift arrives as a press of its own on the way to G or }.
    if (["Shift", "Alt", "AltGraph", "CapsLock"].includes(e.key)) return null
    const before = now() - heldAt < PREFIX_MS ? held : ""
    held = ""
    if (e.metaKey) return null
    if (e.ctrlKey) return e.key === "d" || e.key === "u" ? diff({ to: "half", by: e.key === "d" ? 1 : -1 }) : null

    if (/^[g[\]]$/.test(before)) return Object.hasOwn(DOUBLE, before + e.key) ? DOUBLE[before + e.key]! : null
    if (/^[1-9]$/.test(e.key) || (e.key === "0" && before)) return hold(before + e.key)
    const count = before ? Math.min(Number(before), MAX_COUNT) : null
    if (e.key === "j" || e.key === "k") return diff({ to: "lines", by: (e.key === "j" ? 1 : -1) * (count ?? 1) })
    if (e.key === "G") return diff(count === null ? { to: "end" } : { to: "line", line: count })
    if (/^[g[\]]$/.test(e.key)) return hold(e.key)
    // With caps lock on, V without shift is the key to talk.
    if (!Object.hasOwn(SINGLE, e.key) || (e.key === "V" && e.shiftKey === false) || (e.key === " " && e.shiftKey)) return null
    // Held down, only scrolling repeats: a file must not fly past.
    return e.repeat && e.key !== "h" && e.key !== "l" ? "wait" : SINGLE[e.key]!
  }
}

const PRESSED_BY_SPACE = 'button:not([role="option"], [aria-selected="true"]), a[href], summary, [role="button"], input'
/** Dialogs, popovers and lists other than the files have keys of their own. */
const ELSEWHERE = '[role="dialog"], [role="menu"], [role="combobox"], [role="listbox"]:not(.files), select'

export function useLetterKeys({
  on,
  onAction,
  onLeaveField,
}: {
  /** Off by choice, or because something covers the window. */
  on: boolean
  onAction(action: LetterAction): void
  /** Escape in a text field, once the field itself has no more use for it. */
  onLeaveField(): void
}): void {
  const latest = useRef({ on, onAction, onLeaveField })
  latest.current = { on, onAction, onLeaveField }
  useEffect(() => {
    const read = createKeyReader()
    // In the bubble phase: whatever has focus answers first.
    const onKey = (e: KeyboardEvent) => {
      const { on, onAction, onLeaveField } = latest.current
      if (!on || e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector(".mf-modal-backdrop")) return
      const target = e.target instanceof Element ? e.target : document.body
      if (target.closest(ELSEWHERE)) return
      if (isTextEntry(target)) {
        if (e.key === "Escape") onLeaveField()
        return
      }
      // In the file list and on a chunk's title these two already go up and down.
      if ((e.key === "j" || e.key === "k") && target.closest(".files, .mf-chunk-head-btn")) return
      // On a button it presses that button. A file or tab just clicked is open already.
      if (e.key === " " && target.closest(PRESSED_BY_SPACE)) return
      const action = read(e)
      if (!action) return
      // Escape has other uses, such as leaving full screen.
      if (action !== "wait" && action.do === "unselect") return onAction(action)
      e.preventDefault()
      if (action !== "wait") onAction(action)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
}
