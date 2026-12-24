/**
 * A textarea that never loses a character. It is uncontrolled: React never writes its value
 * while the person types, so re-renders cannot move the caret or drop the undo history.
 * Each `draftKey` gets its own element, so undo can never pull text across from another field.
 */
import {
  forwardRef,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
  type Ref,
  type TextareaHTMLAttributes,
} from "react"
import { createDraftStore, useDraft, type DraftStore } from "./useDraft.ts"

export interface TextFieldHandle {
  readonly draftKey: string
  getValue(): string
  focus(): void
  /** Empty the field and forget the draft. */
  clear(): void
  /** Put text back (a failed send) in front of anything typed since. */
  restore(text: string): void
  /** Put text at the end, and select part of it. */
  append(text: string, select: [from: number, to: number]): void
  /** Type at the caret, with a space where words would touch. */
  insert(text: string): void
}

type NativeProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "defaultValue" | "onChange" | "onInput" | "onSubmit">

export interface TextFieldProps extends NativeProps {
  draftKey: string
  /** Where drafts are kept. Defaults to memory for the life of this component. */
  store?: DraftStore
  /** Shown when there is no draft yet, e.g. a saved setting. */
  initialValue?: string
  /** Called for Enter (without Shift). Without it, Enter adds a line. */
  onSubmit?: (text: string) => void
  /** Where Enter adds a line even with `onSubmit`. */
  newlineAt?: (text: string, caret: number) => boolean
  /** Return true when Escape was used up. */
  onEscape?: () => boolean | void
  /** Also called once when the field appears. */
  onValueChange?: (text: string) => void
  /** Height at which the field starts to scroll, in pixels. */
  maxHeight?: number
}

export function joinDrafts(restored: string, typed: string): string {
  return typed ? `${restored}\n${typed}` : restored
}

function resize(node: HTMLTextAreaElement, maxHeight: number) {
  const scrollTop = node.scrollTop
  node.style.height = "auto"
  const needed = node.scrollHeight
  if (!needed) return
  const border = node.offsetHeight - node.clientHeight
  node.style.height = `${Math.min(needed + border, maxHeight)}px`
  node.style.overflowY = needed + border > maxHeight ? "auto" : "hidden"
  const atEnd = node.selectionStart === node.value.length
  node.scrollTop = atEnd ? node.scrollHeight : scrollTop
}

interface InnerProps extends TextFieldProps {
  handle: Ref<TextFieldHandle>
  refocus: MutableRefObject<boolean>
}

function Field({
  draftKey,
  store,
  initialValue,
  onSubmit,
  newlineAt,
  onEscape,
  onValueChange,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  maxHeight = 180,
  handle,
  refocus,
  rows = 1,
  ...rest
}: InnerProps) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const draft = useDraft(draftKey, store)
  const composing = useRef(false)
  const justComposed = useRef(false)

  const changed = () => {
    const node = ref.current
    if (!node) return
    draft.write(node.value)
    resize(node, maxHeight)
    onValueChange?.(node.value)
  }

  const appear = useEffectEvent((node: HTMLTextAreaElement) => {
    node.value = draft.read() ?? initialValue ?? ""
    const caret = draft.store.caret.get(draftKey)
    const end = node.value.length
    node.setSelectionRange(Math.min(caret?.start ?? end, end), Math.min(caret?.end ?? end, end))
    resize(node, maxHeight)
    node.scrollTop = caret?.scrollTop ?? node.scrollHeight
    if (refocus.current) {
      refocus.current = false
      node.focus({ preventScroll: true })
    }
    onValueChange?.(node.value)
  })
  const fit = useEffectEvent((node: HTMLTextAreaElement) => resize(node, maxHeight))
  const leave = useEffectEvent((node: HTMLTextAreaElement) => {
    draft.store.caret.set(draftKey, { start: node.selectionStart, end: node.selectionEnd, scrollTop: node.scrollTop })
    if (document.activeElement === node) refocus.current = true
  })
  // The component is keyed by draftKey: this runs once per field.
  useLayoutEffect(() => {
    const node = ref.current!
    appear(node)
    let width = node.clientWidth
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (node.clientWidth === width) return
            width = node.clientWidth
            fit(node)
          })
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      leave(node)
    }
  }, [])

  useImperativeHandle(handle, () => ({
    draftKey,
    getValue: () => ref.current?.value ?? "",
    focus: () => ref.current?.focus(),
    clear() {
      const node = ref.current
      if (!node) return
      node.value = ""
      draft.clear()
      resize(node, maxHeight)
      onValueChange?.("")
    },
    append(text, [from, to]) {
      const node = ref.current
      if (!node) return
      node.focus()
      const { value } = node
      node.setSelectionRange(value.length, value.length)
      document.execCommand?.("insertText", false, text)
      if (node.value !== value + text) node.value = value + text
      changed()
      node.setSelectionRange(value.length + from, value.length + to)
    },
    insert(text) {
      const node = ref.current
      if (!node) return
      node.focus()
      const { selectionStart: start, selectionEnd: end, value } = node
      const next = `${start > 0 && !/\s/.test(value[start - 1]!) ? " " : ""}${text}${end < value.length && !/\s/.test(value[end]!) ? " " : ""}`
      // insertText keeps the undo history.
      document.execCommand?.("insertText", false, next)
      if (node.value === value) node.setRangeText(next, start, end, "end")
      changed()
    },
    restore(text) {
      const node = ref.current
      if (!node) return
      const typed = node.value
      const next = joinDrafts(text, typed)
      const { selectionStart: start, selectionEnd: end } = node
      const shift = next.length - typed.length
      if (typed && document.activeElement === node) {
        // insertText keeps the undo history of what was typed since.
        node.setSelectionRange(0, 0)
        document.execCommand?.("insertText", false, next.slice(0, shift))
      }
      if (node.value !== next) node.value = next
      if (typed) node.setSelectionRange(start + shift, end + shift)
      else node.setSelectionRange(next.length, next.length)
      changed()
    },
  }))

  const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return
    // WebKit fires compositionend before the keydown that committed it, with keyCode 229.
    const inComposition = e.nativeEvent.isComposing || e.keyCode === 229 || composing.current || justComposed.current
    if (inComposition) return
    if (e.key === "Escape" && onEscape?.()) {
      e.preventDefault()
      e.stopPropagation()
    }
    if (e.key === "Enter" && onSubmit && !e.shiftKey && !e.altKey && !newlineAt?.(e.currentTarget.value, e.currentTarget.selectionStart)) {
      e.preventDefault()
      if (!e.repeat) onSubmit(e.currentTarget.value)
    }
  }

  return (
    <textarea
      {...rest}
      ref={ref}
      rows={rows}
      onInput={changed}
      onKeyDown={keyDown}
      onCompositionStart={(e) => {
        composing.current = true
        onCompositionStart?.(e)
      }}
      onCompositionEnd={(e) => {
        composing.current = false
        // Cleared after the current task, which is when the committing keydown arrives.
        justComposed.current = true
        setTimeout(() => {
          justComposed.current = false
        }, 0)
        changed()
        onCompositionEnd?.(e)
      }}
    />
  )
}

export const TextField = forwardRef<TextFieldHandle, TextFieldProps>(function TextField(props, handle) {
  const refocus = useRef(false)
  // Outlives the per-key elements, so drafts survive switching keys without a store prop.
  const [own] = useState(() => createDraftStore())
  return <Field key={props.draftKey} {...props} store={props.store ?? own} handle={handle} refocus={refocus} />
})
