/**
 * Whether the chat composer has focus or holds text. Read from the page, because a draft is put
 * back without any event when the file changes, and the pane does not report it.
 */
import { useCallback, useEffect, useState } from "react"

const INTERVAL_MS = 250

function read(): boolean {
  const field = document.querySelector<HTMLTextAreaElement>(".app-chat .mfc-composer textarea")
  return Boolean(field && (document.activeElement === field || field.value.trim() !== ""))
}

export function useChatBusy(): boolean {
  const [busy, setBusy] = useState(false)
  const check = useCallback(() => setBusy(read()), [])
  // The pane's own effects have run by now, so a restored draft is already in the field.
  useEffect(check)
  useEffect(() => {
    const later = () => queueMicrotask(check)
    const events = ["focusin", "focusout", "input"] as const
    for (const name of events) document.addEventListener(name, later, true)
    const timer = setInterval(check, INTERVAL_MS)
    return () => {
      for (const name of events) document.removeEventListener(name, later, true)
      clearInterval(timer)
    }
  }, [check])
  return busy
}
