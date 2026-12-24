import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react"
import type { HostThread } from "@meatfirewall/shared"
import { Button, Clamp, MarkdownView, cx, isSafeHttpsUrl } from "../../components/index.ts"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat/index.ts"
import { inCode, suggestionBlock } from "./suggestion.ts"
import { where, type LineDraft, type LineItem, type LineCommentsState } from "./useLineComments.ts"
import "./comments.css"

export interface LineCommentsProps {
  state: LineCommentsState
  drafts: DraftStore
  /** The author's own go out with their context, a reviewer's with the review. */
  own: boolean
  /** Where the pull request is: "GitHub" or "GitLab". */
  host: string
  onOpenExternalUrl(url: string): void
  /** Shows the line in the diff. */
  onShow(item: LineItem): void
  /** The field was left, by saving or by Escape: back to the code. */
  onDone(): void
  onDelete(item: LineItem): void
}

const lineName = (at: Pick<LineItem, "side" | "line" | "startLine">) => where(at).replace(/^./, (c) => c.toUpperCase())

/** The code a comment is about: its first line, and how many follow. */
function Quote({ text }: { text: string }) {
  const lines = text.split("\n").filter((l) => l.trim())
  if (!lines.length) return null
  return (
    <code className="mf-line-comment__quote">
      {lines[0]!.trim()}
      {lines.length > 1 && ` … ${lines.at(-1)!.trim()}`}
    </code>
  )
}

/** A bot says so once, beside its name. */
function Who({ name }: { name: string }) {
  const bot = name.endsWith("[bot]")
  return (
    <span className="mf-line-comment__who">
      @{bot ? name.slice(0, -5) : name}
      {bot && <span className="mf-line-comment__bot"> bot</span>}
    </span>
  )
}

/** A comment's first words, without its formatting. */
export function gist(body: string): string {
  const text = body.replace(/<!--[\s\S]*?-->|<[^>]*>/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  const line = text
    .split("\n")
    .map((l) =>
      l
        .replace(/^[\s#>*+|-]+|[*`|]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .find((l) => /[\p{L}\p{N}]/u.test(l))
  return (line ?? "").slice(0, 160)
}

interface Outside {
  host: string
  onOpenExternalUrl(url: string): void
}

function OnHost({ thread, host, onOpenExternalUrl }: { thread: HostThread } & Outside) {
  const url = isSafeHttpsUrl(thread.comments[0]!.url)
  if (!url) return null
  const what = thread.path === null ? "Open" : "Reply"
  return (
    <button
      type="button"
      role="link"
      className="mf-line-comment__link"
      aria-label={`${what} on ${host}`}
      title={`${what} on ${host}`}
      onClick={() => onOpenExternalUrl(url)}
    >
      {what}
    </button>
  )
}

/** What was said on GitHub or GitLab, by anyone: shown as formatted text without pictures or HTML. */
function Said({ thread, quote, onOpenExternalUrl }: { thread: HostThread; quote?: string } & Pick<Outside, "onOpenExternalUrl">) {
  return thread.comments.map((c, i) => (
    <div key={i} className={cx("mf-line-comment__said", i > 0 && "mf-line-comment__said--reply")}>
      {i > 0 && (
        <div className="mf-line-comment__head">
          <Who name={c.author} />
        </div>
      )}
      <Clamp what="comment">
        <MarkdownView className="mf-line-comment__body" content={c.body} suggestionFor={quote} onOpenExternalUrl={onOpenExternalUrl} />
      </Clamp>
    </div>
  ))
}

/** One the reviewer model found nothing in for a reviewer: a line that says what it is, and opens. */
function Quiet({
  thread,
  startOpen = false,
  children,
  ...props
}: { thread: HostThread; startOpen?: boolean; children: ReactNode } & HTMLAttributes<HTMLElement>) {
  const [open, setOpen] = useState(startOpen)
  // Its pin in the diff was clicked.
  useEffect(() => {
    if (startOpen) setOpen(true)
  }, [startOpen])
  return (
    <article {...props} className={cx("mf-line-comment mf-line-comment--quiet", startOpen && "is-active")}>
      <button type="button" className="mf-line-comment__quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="mf-line-comment__quiet-top">
          <Who name={thread.comments[0]!.author} />
          <span className="mf-line-comment__gist">{gist(thread.comments[0]!.body)}</span>
        </span>
        <span className="mf-line-comment__why">Hidden: {thread.irrelevant}</span>
      </button>
      {open && children}
    </article>
  )
}

/** Conversations out of the way until asked for. */
function Fold({ label, threads, ...outside }: { label: string; threads: HostThread[] } & Outside) {
  // Not before it is open: there may be hundreds.
  const [open, setOpen] = useState(false)
  if (!threads.length) return null
  // The hidden ones come last.
  const sorted = [...threads].sort((a, b) => Number(Boolean(a.irrelevant)) - Number(Boolean(b.irrelevant)))
  const hidden = threads.filter((t) => t.irrelevant).length
  return (
    <details className="mf-line-comments__fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {label} ({hidden ? `${threads.length}, ${hidden} hidden` : threads.length})
      </summary>
      {open && (
        <div className="mf-line-comments__list">
          {sorted.map((t) => {
            const head = (
              <div className="mf-line-comment__head">
                {t.path !== null && <span className="mf-line-comment__where">{lineName(t)}</span>}
                {!t.irrelevant && <Who name={t.comments[0]!.author} />}
                <OnHost thread={t} {...outside} />
              </div>
            )
            const said = (
              <>
                {head}
                <Said thread={t} onOpenExternalUrl={outside.onOpenExternalUrl} />
              </>
            )
            return t.irrelevant ? (
              <Quiet key={t.id} thread={t}>
                {said}
              </Quiet>
            ) : (
              <article key={t.id} className="mf-line-comment">
                {said}
              </article>
            )
          })}
        </div>
      )}
    </details>
  )
}

/** Where a comment ends up that is about lines the diff leaves out. */
const detour = (line: number, host: string) =>
  host === "GitHub"
    ? `Outside the diff. Posted on line ${line}, the nearest in it, with a link to this code.`
    : `Outside the diff. ${host} gets it in the text of your note.`

function Editor({
  draft,
  state,
  drafts,
  host,
  onDone,
}: {
  host: string
  draft: LineDraft
  state: LineCommentsState
  drafts: DraftStore
  onDone(): void
}) {
  const field = useRef<TextFieldHandle>(null)
  const box = useRef<HTMLDivElement>(null)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  // Each opening is a new object, also of the same line.
  useEffect(() => {
    field.current?.focus()
    box.current?.scrollIntoView?.({ block: "nearest" })
  }, [draft])
  const suggest = () => {
    const { text, select } = suggestionBlock(draft.quote)
    const lead = field.current?.getValue().trim() ? "\n\n" : ""
    field.current?.append(lead + text, [lead.length + select[0], lead.length + select[1]])
  }
  const save = async (value: string) => {
    if (busy) return
    setBusy(true)
    const saved = await state.save(value)
    setBusy(false)
    if (saved) onDone()
  }
  return (
    <div
      ref={box}
      className="mf-line-comment mf-line-comment--draft"
      role="group"
      aria-label={`Comment on ${lineName(draft).toLowerCase()}`}
    >
      <div className="mf-line-comment__head">
        <span className="mf-line-comment__where">{lineName(draft)}</span>
      </div>
      <Quote text={draft.quote} />
      {draft.through !== undefined && <div className="mf-line-comment__hint">{detour(draft.through, host)}</div>}
      <TextField
        ref={field}
        draftKey={draft.draftKey}
        store={drafts}
        initialValue={draft.editing?.body}
        className="mf-line-comment__field"
        placeholder={draft.startLine ? "What about these lines?" : "What about this line?"}
        newlineAt={inCode}
        aria-label={`Comment on ${lineName(draft).toLowerCase()}`}
        rows={2}
        maxHeight={320}
        onValueChange={setText}
        onSubmit={(value) => void save(value)}
        onEscape={() => {
          // What was typed stays in the card. An empty one just goes away.
          if (!field.current?.getValue().trim()) state.cancel()
          onDone()
          return true
        }}
      />
      <div className="mf-line-comment__foot">
        {draft.side === "new" && (
          <Button
            variant="ghost"
            size="sm"
            title={`Writes the code into your comment, for you to change. ${draft.through === undefined ? "The author can apply it with one click on GitHub." : "It is posted as a diff to read, since these lines are not in this one."}`}
            onClick={suggest}
          >
            Suggest a change
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={() => (state.cancel(), onDone())}>
          Discard
        </Button>
        <Button variant="primary" size="sm" disabled={busy || !text.trim()} onClick={() => void save(field.current?.getValue() ?? text)}>
          Save
        </Button>
      </div>
    </div>
  )
}

export function LineComments({ state, drafts, own, host, onOpenExternalUrl, onShow, onDone, onDelete }: LineCommentsProps) {
  const { items, resolved, general, imported, draft, active, error } = state
  const box = useRef<HTMLElement>(null)
  useEffect(() => {
    if (active) box.current?.querySelector(`[data-comment="${CSS.escape(active)}"]`)?.scrollIntoView?.({ block: "nearest" })
  }, [active])
  if (!items.length && !resolved.length && !general.length && !imported.error && !draft && !error) return null
  // The one being written sits where it will be once saved.
  const before = draft && !draft.editing ? items.filter((i) => i.row !== undefined && state.order(i.row, draft.row) <= 0).length : -1
  const editor = draft && <Editor key="editor" draft={draft} state={state} drafts={drafts} host={host} onDone={onDone} />
  const cards = items.map((item) => {
    if (draft?.editing && draft.editing.id === item.own?.id) return editor
    const open = Boolean(item.own && !item.own.sentAt)
    const content = (
      <>
        <div className="mf-line-comment__head">
          <span className={cx("mf-line-comment__n", !open && "mf-line-comment__n--fixed")} aria-hidden="true">
            {item.n}
          </span>
          {item.row === undefined ? (
            <span className="mf-line-comment__where">{lineName(item)}</span>
          ) : (
            <button type="button" className="mf-line-comment__where" title="Show it in the diff" onClick={() => onShow(item)}>
              {lineName(item)}
            </button>
          )}
          {item.by && !item.thread?.irrelevant && <Who name={item.by} />}
          {item.own?.sentAt && <span>Posted</span>}
          {item.thread && <OnHost thread={item.thread} host={host} onOpenExternalUrl={onOpenExternalUrl} />}
          {open && (
            <span className="mf-line-comment__actions">
              <Button variant="ghost" size="sm" aria-label={`Edit comment ${item.n}`} onClick={() => state.edit(item)}>
                Edit
              </Button>
              <Button variant="ghost" size="sm" aria-label={`Delete comment ${item.n}`} onClick={() => onDelete(item)}>
                Delete
              </Button>
            </span>
          )}
        </div>
        {/* A lone bracket says nothing about where it is. */}
        {item.quote && /[\p{L}\p{N}]/u.test(item.quote) && <Quote text={item.quote} />}
        {item.thread ? (
          <Said thread={item.thread} quote={item.quote} onOpenExternalUrl={onOpenExternalUrl} />
        ) : (
          <Clamp what="comment">
            <MarkdownView
              className="mf-line-comment__body"
              content={item.body}
              suggestionFor={item.side === "new" ? item.quote : undefined}
              onOpenExternalUrl={onOpenExternalUrl}
            />
          </Clamp>
        )}
        {open && item.through !== undefined && <div className="mf-line-comment__hint">{detour(item.through, host)}</div>}
        {item.row === undefined && item.line !== null && !(state.reading && !item.thread) && (
          <div className="mf-line-comment__hint">
            {item.thread && !item.thread.outdated ? "This line is not in the diff on screen" : "This code has changed since"}
            {open && !own ? ". The comment goes into the text of your review" : ""}.
          </div>
        )}
      </>
    )
    const card = { "data-comment": item.key, "aria-label": `Comment ${item.n}` }
    return item.thread?.irrelevant ? (
      <Quiet key={item.key} {...card} thread={item.thread} startOpen={item.key === active}>
        {content}
      </Quiet>
    ) : (
      <article key={item.key} {...card} className={cx("mf-line-comment", item.key === active && "is-active")}>
        {content}
      </article>
    )
  })
  if (before >= 0) cards.splice(before, 0, editor)
  return (
    <section ref={box} className="mf-line-comments" aria-label="Comments on lines">
      {cards}
      {error && (
        <div className="mfc-state mfc-error" role="alert">
          {error}
        </div>
      )}
      {items.some((i) => i.own && !i.own.sentAt) && (
        <div className="mf-line-comment__hint">
          {!own
            ? "Only you see these until you submit your review."
            : host === "GitHub"
              ? "Yours are posted on their lines when you upload your context."
              : "Your colleagues get yours with the context you upload."}
        </div>
      )}
      {imported.error && (
        <div className="mfc-state mfc-error" role="alert">
          The comments on {host} could not be read: {imported.error.message}{" "}
          <Button variant="ghost" size="sm" onClick={imported.retry}>
            Try again
          </Button>
        </div>
      )}
      {imported.stale && !imported.error && (
        <div className="mf-line-comment__hint">{host} could not be reached. Newer comments may be missing.</div>
      )}
      <Fold label="Resolved" threads={resolved} host={host} onOpenExternalUrl={onOpenExternalUrl} />
      <Fold label="On the whole pull request" threads={general} host={host} onOpenExternalUrl={onOpenExternalUrl} />
    </section>
  )
}
