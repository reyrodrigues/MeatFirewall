import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react"
import { TextField, joinDrafts, type TextFieldHandle } from "./TextField.tsx"
import type { DraftStore } from "./useDraft.ts"
import type { PendingStore } from "./pending.ts"

export interface ComposerHandle {
  focus(): void
  /** Put text back into the field for `key`, or into its draft when another is shown. */
  restore(key: string, text: string): void
  insert(text: string): void
  submit(): void
  hasText(): boolean
}

export interface ComposerProps {
  draftKey: string
  drafts: DraftStore
  pending: PendingStore
  label: string
  placeholder: string
  running: boolean
  hint?: string
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
  /** Reports whether the composer currently has focus or non-whitespace text. */
  onBusyChange?: (busy: boolean) => void
  /** Escape goes here instead of stopping a running answer. */
  onLeave?: () => void
  handle?: Ref<ComposerHandle>
  /** Buttons beside Send. */
  tools?: ReactNode
}

export function Composer({
  draftKey,
  drafts,
  pending,
  label,
  placeholder,
  running,
  hint,
  onSend,
  onStop,
  onBusyChange,
  onLeave,
  handle,
  tools,
}: ComposerProps) {
  const field = useRef<TextFieldHandle>(null)
  const [hasText, setHasText] = useState(false)
  const [focused, setFocused] = useState(false)
  const onBusyChangeRef = useRef(onBusyChange)
  onBusyChangeRef.current = onBusyChange
  const busy = focused || hasText
  useEffect(() => {
    onBusyChangeRef.current?.(busy)
  }, [busy])
  useEffect(() => () => onBusyChangeRef.current?.(false), [])
  const restore = (key: string, text: string) => {
    if (field.current?.draftKey === key) field.current.restore(text)
    else {
      drafts.set(key, joinDrafts(text, drafts.get(key) ?? ""))
      // The remembered caret belonged to the emptied field.
      drafts.caret.delete(key)
    }
  }

  const submit = () => {
    const current = field.current
    if (!current) return
    const typed = current.getValue()
    const text = typed.replace(/^\s*\n|\s+$/g, "")
    if (!text) return
    const key = current.draftKey
    // Held before the field is emptied: there is no moment when the text is nowhere.
    const held = pending.hold(key, text, typed)
    current.clear()
    current.focus()
    void onSend(text).then((ok) => {
      if (ok) return pending.done(key, held)
      if (!field.current) return pending.abandon(held)
      // The person may be on another file by now: the text goes back to the one it was for.
      restore(key, typed)
      pending.done(key, held)
    })
  }

  useImperativeHandle(handle, () => ({
    focus: () => field.current?.focus(),
    restore,
    insert: (text) => field.current?.insert(text),
    submit,
    hasText: () => Boolean(field.current?.getValue().trim()),
  }))

  return (
    <div className="mfc-composer">
      <TextField
        ref={field}
        className="mfc-input"
        draftKey={draftKey}
        store={drafts}
        aria-label={label}
        placeholder={placeholder}
        onSubmit={submit}
        onEscape={() => {
          if (onLeave) {
            onLeave()
            return true
          }
          if (!running) return false
          onStop()
          return true
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onValueChange={(v) => setHasText(v.trim() !== "")}
      />
      <div className="mfc-toolbar">
        <span className="mfc-spacer" />
        {running ? <span className="mfc-hint">Enter queues</span> : hint ? <span className="mfc-hint">{hint}</span> : null}
        {tools}
        {running ? (
          <button
            type="button"
            className="mfc-send mfc-stop"
            aria-label="Stop the reviewer"
            title={onLeave ? "Stop" : "Stop (Esc)"}
            onClick={() => {
              field.current?.focus()
              onStop()
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <rect width="10" height="10" rx="2" fill="currentColor" />
            </svg>
          </button>
        ) : null}
        <button type="button" className="mfc-send" aria-label="Send" title="Send (Enter)" disabled={!hasText} onClick={submit}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>
      </div>
    </div>
  )
}
