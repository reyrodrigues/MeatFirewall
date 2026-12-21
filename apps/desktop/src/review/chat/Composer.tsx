import { useRef, useState, type Ref, useImperativeHandle } from "react"
import { TextField, joinDrafts, type TextFieldHandle } from "./TextField.tsx"
import type { DraftStore } from "./useDraft.ts"

export interface ComposerHandle {
  focus(): void
}

export interface ComposerProps {
  draftKey: string
  drafts: DraftStore
  label: string
  placeholder: string
  running: boolean
  modelLabel: string
  hint?: string
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
  onOpenModelPicker?: () => void
  handle?: Ref<ComposerHandle>
}

export function Composer({ draftKey, drafts, label, placeholder, running, modelLabel, hint, onSend, onStop, onOpenModelPicker, handle }: ComposerProps) {
  const field = useRef<TextFieldHandle>(null)
  const [hasText, setHasText] = useState(false)
  useImperativeHandle(handle, () => ({ focus: () => field.current?.focus() }))

  const submit = () => {
    const current = field.current
    if (!current) return
    const typed = current.getValue()
    const text = typed.replace(/^\s*\n|\s+$/g, "")
    if (!text) return
    const key = current.draftKey
    current.clear()
    current.focus()
    void onSend(text).then((ok) => {
      if (ok) return
      // The person may be on another file by now: the text goes back to the one it was for.
      if (field.current?.draftKey === key) field.current.restore(typed)
      else {
        drafts.set(key, joinDrafts(typed, drafts.get(key) ?? ""))
        // The remembered caret belonged to the emptied field.
        drafts.caret.delete(key)
      }
    })
  }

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
          if (!running) return false
          onStop()
          return true
        }}
        onValueChange={(v) => setHasText(v.trim() !== "")}
      />
      <div className="mfc-toolbar">
        <button type="button" className="mfc-model" disabled={!onOpenModelPicker} onClick={onOpenModelPicker} aria-label={`Reviewer model: ${modelLabel}`}>
          <span className="mfc-dot" />{modelLabel}
          {onOpenModelPicker ? <span aria-hidden="true">⌄</span> : null}
        </button>
        <span className="mfc-spacer" />
        {running ? <span className="mfc-hint">Enter queues</span> : hint ? <span className="mfc-hint">{hint}</span> : null}
        {running ? (
          <button type="button" className="mfc-send mfc-stop" aria-label="Stop the reviewer" title="Stop (Esc)" onClick={() => { field.current?.focus(); onStop() }}>
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="2" fill="currentColor" /></svg>
          </button>
        ) : null}
        <button type="button" className="mfc-send" aria-label="Send" title="Send (Enter)" disabled={!hasText} onClick={submit}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
        </button>
      </div>
    </div>
  )
}
