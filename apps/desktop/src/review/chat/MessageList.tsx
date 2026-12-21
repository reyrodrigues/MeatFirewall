import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ChatMessage } from "@meatfirewall/shared"
import { Markdown, type MarkdownProps } from "./Markdown.tsx"
import type { Outgoing, Thread } from "./store.ts"

export const SUGGESTIONS = [
  "What could break because of this?",
  "Does this match what the user asked for?",
  "What tests should cover this?",
]

/** How close to the end still counts as reading the end. */
const SLACK = 24

interface RowProps {
  message: ChatMessage
  retryable: boolean
  onRetry: (message: ChatMessage) => void
  onOpenFile?: MarkdownProps["onOpenFile"]
  onOpenLink: MarkdownProps["onOpenLink"]
}

const chunkLabel = (chunkIndex: number | undefined) => (chunkIndex === undefined ? "" : ` · chunk ${chunkIndex + 1}`)

const Row = memo(function Row({ message: m, retryable, onRetry, onOpenFile, onOpenLink }: RowProps) {
  const user = m.role === "user"
  return (
    <article className={`mfc-msg ${user ? "mfc-user" : "mfc-bot"}`} data-status={m.status} data-id={m.id} aria-label={user ? "You" : "MeatFirewall"}>
      <div className="mfc-who">
        {user
          ? <>You <span className="mfc-tag">{m.path}{chunkLabel(m.chunkIndex)}</span></>
          : <><b>MeatFirewall</b>{m.model ? <span>· {m.model.modelId}</span> : null}</>}
      </div>
      {user
        ? <div className="mfc-bubble mfc-plain">{m.text}</div>
        : m.text
          ? <div className="mfc-bubble mfc-md"><Markdown text={m.text} onOpenFile={onOpenFile} onOpenLink={onOpenLink} /></div>
          : m.status === "streaming" ? <div className="mfc-state">Thinking…</div> : null}
      {m.status === "queued" ? <div className="mfc-state">Queued</div> : null}
      {m.status === "stopped" ? <div className="mfc-state">Stopped</div> : null}
      {m.error || m.status === "error" ? <div className="mfc-state mfc-error">{m.error || "The answer failed."}</div> : null}
      {retryable ? <button type="button" className="mfc-small" onClick={() => onRetry(m)}>Retry</button> : null}
    </article>
  )
})

function Pending({ out, path }: { out: Outgoing; path: string }) {
  return (
    <article className="mfc-msg mfc-user" data-status="sending" aria-label="You">
      <div className="mfc-who">You <span className="mfc-tag">{path}{chunkLabel(out.chunkIndex)}</span></div>
      <div className="mfc-bubble mfc-plain">{out.text}</div>
      <div className="mfc-state">Sending…</div>
    </article>
  )
}

export interface MessageListProps {
  path: string
  thread: Thread
  /** The chat also takes instructions to the app. */
  commands?: boolean
  onRetry: (message: ChatMessage) => void
  onReload: () => void
  onSuggest: (question: string) => void
  onOpenFile?: MarkdownProps["onOpenFile"]
  onOpenLink: MarkdownProps["onOpenLink"]
}

/** Give one per thread (by React key): scroll position starts fresh for each. */
export function MessageList({ path, thread, commands, onRetry, onReload, onSuggest, onOpenFile, onOpenLink }: MessageListProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const lastTop = useRef(0)
  const [away, setAway] = useState(false)

  const follow = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const end = el.scrollHeight - el.clientHeight
    // The reader may have scrolled up before their scroll event reached us.
    if (stick.current && el.scrollTop < Math.min(lastTop.current, end) - 1) stick.current = false
    if (stick.current) {
      el.scrollTop = end
      lastTop.current = el.scrollTop
    }
    setAway(!stick.current)
  }, [])

  const onScroll = () => {
    const el = scroller.current!
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= SLACK
    lastTop.current = el.scrollTop
    setAway(!stick.current)
  }

  // A question just sent is always worth showing.
  const sending = useRef(0)
  useLayoutEffect(() => {
    if (thread.outbox.length > sending.current) stick.current = true
    sending.current = thread.outbox.length
    follow()
  })
  // The list also changes height when the composer grows.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => follow())
    observer.observe(scroller.current!)
    observer.observe(content.current!)
    return () => observer.disconnect()
  }, [follow])

  const last = thread.messages[thread.messages.length - 1]
  const empty = thread.loaded && !thread.messages.length && !thread.outbox.length
  return (
    <div className="mfc-list-wrap">
      <div ref={scroller} className="mfc-list" role="log" aria-live="off" aria-label="Messages" tabIndex={0} onScroll={onScroll}>
        <div ref={content} className="mfc-content">
          {thread.loadError
            ? <div className="mfc-state mfc-error">Couldn't load the discussion: {thread.loadError} <button type="button" className="mfc-small" onClick={onReload}>Try again</button></div>
            : !thread.loaded && !thread.messages.length ? <div className="mfc-state">Loading…</div> : null}
          {empty ? (
            <div className="mfc-empty">
              <p>Ask the reviewer about this file.</p>
              {commands ? <p>You can also tell it where to go: “skip”, “next chunk”, “go back”, “open” and a file name.</p> : null}
              {SUGGESTIONS.map((q) => <button type="button" key={q} className="mfc-suggest" onClick={() => onSuggest(q)}>{q}</button>)}
            </div>
          ) : null}
          {thread.messages.map((m, i) => (
            <Row
              key={m.id}
              message={m}
              retryable={(m.status === "error" || m.status === "stopped") && questionFor(thread.messages, i) !== undefined}
              onRetry={onRetry}
              onOpenFile={onOpenFile}
              onOpenLink={onOpenLink}
            />
          ))}
          {thread.outbox.map((out) => <Pending key={out.id} out={out} path={path} />)}
          {thread.awaiting && last?.role === "user" ? <div className="mfc-state">Thinking…</div> : null}
        </div>
      </div>
      {away ? (
        <button type="button" className="mfc-latest" onClick={() => { stick.current = true; lastTop.current = 0; follow() }}>Latest ↓</button>
      ) : null}
    </div>
  )
}

/** The question a failed or stopped message belongs to: itself, or the nearest one above. */
export function questionFor(messages: readonly ChatMessage[], index: number): ChatMessage | undefined {
  // Queued questions can sit between an answer and its own question; skip ones not yet answered.
  for (let i = index; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === "user" && m.status !== "queued") return m
  }
  return undefined
}
