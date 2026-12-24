/** Hold V to talk, let go when done, and press Enter to send what was said. V alone decides nothing. */
import { useEffect, useRef } from "react"
import { isTextEntry } from "../app/textEntry.ts"

/** These use letters to jump to an entry. The file list has no such thing. */
const ELSEWHERE = '[role="menu"], [role="combobox"], [role="listbox"]:not(.files), select'

export interface PushToTalk {
  on: boolean
  /** The dialog on screen was opened by voice, so it can be answered by voice. */
  inDialog: boolean
  press(): void
  /** `away`: the window lost the focus, so nobody knows whether the key is still down. */
  release(away: boolean): void
  /** Enter, with no other key since letting go. */
  onEnter(): void
}

export function usePushToTalk(options: PushToTalk): void {
  const latest = useRef(options)
  latest.current = options
  useEffect(() => {
    let held: string | null = null
    let justTalked = false
    const letGo = (away: boolean) => {
      if (held === null) return
      held = null
      justTalked = !away
      latest.current.release(away)
    }
    // First in line: while V is down it must not be typed, wherever the focus goes meanwhile.
    const capture = (e: KeyboardEvent) => {
      if (held === null) return
      if (e.code === held) {
        e.preventDefault()
        e.stopPropagation()
      }
      // macOS reports no key as released while ⌘ is down.
      else if (e.key === "Meta") letGo(false)
    }
    const down = (e: KeyboardEvent) => {
      const { on, inDialog, press, onEnter } = latest.current
      const spoke = justTalked
      justTalked = false
      if (!on || held !== null || e.defaultPrevented || e.isComposing || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)
        return
      const target = e.target instanceof Element ? e.target : document.body
      if (isTextEntry(target) || target.closest(ELSEWHERE)) return
      if (!inDialog && (target.closest('[role="dialog"]') || document.querySelector(".mf-modal-backdrop"))) return
      if (e.key.toLowerCase() === "v") {
        e.preventDefault()
        held = e.code
        press()
      } else if (e.key === "Enter" && spoke && !target.closest("button, a, summary, [role=option]")) {
        e.preventDefault()
        onEnter()
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === held) letGo(false)
    }
    const away = () => letGo(true)
    window.addEventListener("keydown", capture, true)
    window.addEventListener("keydown", down)
    window.addEventListener("keyup", up, true)
    window.addEventListener("blur", away)
    return () => {
      window.removeEventListener("keydown", capture, true)
      window.removeEventListener("keydown", down)
      window.removeEventListener("keyup", up, true)
      window.removeEventListener("blur", away)
      letGo(true)
    }
  }, [])
}
