import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useImperativeHandle,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react"
import type { ChatMessage, CoreClient, ModelRef } from "@meatfirewall/shared"
import { onCoreRestarted } from "../../bridge/status.ts"
import { Composer, type ComposerHandle } from "./Composer.tsx"
import { MessageList, questionFor } from "./MessageList.tsx"
import { createPendingStore } from "./pending.ts"
import { ChatStore, isRunning, threadKey, type Thread } from "./store.ts"
import { browserStorage, createDraftStore } from "./useDraft.ts"
import "./chat.css"

export type ChatHandle = Pick<ComposerHandle, "insert" | "submit" | "hasText">

export interface ChatPaneProps {
  core: CoreClient
  prId: string
  path: string
  /** Set for a large file: questions are about this chunk (0-based). */
  chunkIndex?: number
  model?: ModelRef
  /** Why nothing can be asked. The messages stay readable; the text field goes. */
  off?: ReactNode
  onOpenFile?: (path: string, line?: number) => void
  /** Opens an https link outside the app. The Tauri shell must pass its opener. */
  onOpenLink?: (url: string) => void
  /** A question is about to be sent, e.g. to pause autopilot. */
  onSend?: () => void
  /** Reports whether the chat composer has focus or holds text (e.g. to pause autopilot). */
  onBusyChange?: (busy: boolean) => void
  /** Escape in the text field. Without it, that stops a running answer, as Escape does elsewhere in the pane. */
  onLeave?: () => void
  /** Typed text goes here first. True when it was an instruction to the app, so nothing is sent. */
  onCommand?: (text: string) => boolean
  /** What the last instruction did, with one thing to do about it. */
  notice?: { text: string; action?: { label: string; run(): void } } | null
  handle?: Ref<ChatHandle>
  /** Buttons beside Send, and a line above the text field. */
  tools?: ReactNode
  caption?: ReactNode
  /** Puts the messages somewhere, e.g. in a tab. The text field stays below it, whatever it shows. */
  frame?: (messages: ReactNode, count: number) => ReactNode
  /** Next to the send button, e.g. "Sending pauses autopilot". */
  hint?: string
}

const openInBrowser = (url: string) => void window.open(url, "_blank", "noopener,noreferrer")

/** A stable identity for a callback prop, so memoized messages survive parent re-renders. */
function useStable<A extends unknown[]>(fn: (...args: A) => void) {
  const ref = useRef(fn)
  ref.current = fn
  return useCallback((...args: A) => ref.current(...args), [])
}

/** What a screen reader hears: changes of state, never the stream itself. */
function useAnnouncement(key: string, thread: Thread) {
  const [text, setText] = useState("")
  const seen = useRef<{ key: string; loaded: boolean; status: Map<string, string> }>({ key, loaded: false, status: new Map() })
  useEffect(() => {
    const previous = seen.current
    const same = previous.key === key && previous.loaded
    let next = ""
    for (const m of thread.messages) {
      if (!same || previous.status.get(m.id) === m.status) continue
      if (m.status === "queued") next = "Question queued"
      else if (m.role !== "assistant") continue
      else if (m.status === "streaming") next = "The reviewer is answering"
      else if (m.status === "done") next = m.error ? `Answer ready: ${m.error}` : "Answer ready"
      else if (m.status === "stopped") next = "Answer stopped"
      else next = `Answer failed: ${m.error ?? "unknown error"}`
    }
    if (previous.key !== key) setText("")
    if (next) setText(next)
    seen.current = { key, loaded: thread.loaded, status: new Map(thread.messages.map((m) => [m.id, m.status])) }
  }, [key, thread])
  return text
}

export const ChatPane = memo(function ChatPane({
  core,
  prId,
  path,
  chunkIndex,
  model,
  off,
  onOpenFile,
  onOpenLink = openInBrowser,
  onSend,
  onBusyChange,
  onLeave,
  onCommand,
  notice,
  handle,
  tools,
  caption,
  frame,
  hint,
}: ChatPaneProps) {
  const store = useMemo(() => new ChatStore(core), [core])
  const [drafts] = useState(() => createDraftStore(browserStorage()))
  const [pending] = useState(() => createPendingStore(browserStorage()))
  const composer = useRef<ComposerHandle>(null)
  useImperativeHandle(handle, () => ({
    insert: (text) => composer.current?.insert(text),
    submit: () => composer.current?.submit(),
    hasText: () => composer.current?.hasText() ?? false,
  }))
  // Subscribe before loading, so nothing falls between the two.
  useEffect(() => store.start(), [store])
  useEffect(() => void store.load(prId, path), [store, prId, path])
  useEffect(() => onCoreRestarted(core, () => void store.restarted(prId, path)), [core, store, prId, path])
  const thread = useSyncExternalStore(store.subscribe, () => store.get(prId, path))
  const key = threadKey(prId, path)
  // Text that was on its way when the app last quit, once the history says it never arrived.
  useEffect(() => {
    if (off || !thread.loaded || thread.loadError) return
    const lost = pending.takeLost(key, thread.messages)
    if (lost.length) composer.current?.restore(key, lost.join("\n"))
  }, [pending, key, thread, off])
  const running = isRunning(thread)
  const announcement = useAnnouncement(key, thread)

  const send = (text: string, chunk = chunkIndex, mayMove = false) => {
    // The field is already empty here: a throwing parent must not cost the question.
    try {
      onSend?.()
    } catch (error) {
      console.error(error)
    }
    return store.send({ prId, path, text, chunkIndex: chunk, model, mayMove })
  }
  const submit = (text: string) => (onCommand?.(text) ? Promise.resolve(true) : send(text, chunkIndex, Boolean(onCommand)))
  const retry = useStable((message: ChatMessage) => {
    const messages = store.get(prId, path).messages
    const question = questionFor(
      messages,
      messages.findIndex((m) => m.id === message.id),
    )
    composer.current?.focus()
    if (question) void send(question.text, question.chunkIndex)
  })
  const openFile = useStable((file: string, line?: number) => onOpenFile?.(file, line))
  const openLink = useStable(onOpenLink)
  const reload = useStable(() => void store.load(prId, path))
  const suggest = useStable((q: string) => {
    composer.current?.focus()
    void send(q)
  })

  const stop = () => void store.stop(prId, path)
  const escape = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || !running) return
    e.preventDefault()
    stop()
  }

  const messages = (
    <MessageList
      key={key}
      modelId={model?.modelId}
      thread={thread}
      commands={Boolean(onCommand)}
      off={Boolean(off)}
      onRetry={retry}
      onReload={reload}
      onSuggest={suggest}
      onOpenFile={onOpenFile ? openFile : undefined}
      onOpenLink={openLink}
    />
  )

  return (
    <section className="mfc-pane" aria-label={`Chat about ${path}`} onKeyDown={escape}>
      {frame ? frame(messages, thread.messages.length + thread.outbox.length) : messages}
      <div className="mfc-sr" role="status" aria-live="polite">
        {announcement}
      </div>
      <div className="mfc-notice" role="status">
        {notice ? <span>{notice.text}</span> : null}
        {notice?.action ? (
          <button type="button" className="mfc-small" onClick={notice.action.run}>
            {notice.action.label}
          </button>
        ) : null}
      </div>
      {thread.actionError ? (
        <div className="mfc-action-error" role="alert">
          {thread.actionError}
        </div>
      ) : null}
      {off ? (
        <div className="mfc-off">{off}</div>
      ) : (
        <>
          {caption}
          <Composer
            handle={composer}
            tools={tools}
            draftKey={key}
            drafts={drafts}
            pending={pending}
            label={chunkIndex === undefined ? `Ask about ${path}` : `Ask about chunk ${chunkIndex + 1} of ${path}`}
            placeholder={chunkIndex === undefined ? "Ask about this file…" : "Ask about this chunk…"}
            running={running}
            hint={hint}
            onSend={submit}
            onStop={stop}
            onBusyChange={onBusyChange}
            onLeave={onLeave}
          />
        </>
      )}
    </section>
  )
})
