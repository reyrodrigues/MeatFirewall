import { useEffect, useRef, useState } from "react"
import { Button, cx } from "../../components/index.ts"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat/index.ts"
import type { LineDraft, LineItem, LineCommentsState } from "./useLineComments.ts"
import "./comments.css"

export interface LineCommentsProps {
  state: LineCommentsState
  drafts: DraftStore
  /** The author's own go out with their context, a reviewer's with the review. */
  own: boolean
  /** Shows the line in the diff. */
  onShow(item: LineItem): void
  /** The field was left, by saving or by Escape: back to the code. */
  onDone(): void
  onDelete(item: LineItem): void
}

const lineName = (at: Pick<LineItem, "side" | "line">) => `${at.side === "old" ? "Removed line" : "Line"} ${at.line}`

function Editor({ draft, state, drafts, onDone }: { draft: LineDraft; state: LineCommentsState; drafts: DraftStore; onDone(): void }) {
  const field = useRef<TextFieldHandle>(null)
  const box = useRef<HTMLDivElement>(null)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  // Each opening is a new object, also of the same line.
  useEffect(() => {
    field.current?.focus()
    box.current?.scrollIntoView?.({ block: "nearest" })
  }, [draft])
  const save = async (value: string) => {
    if (busy) return
    setBusy(true)
    const saved = await state.save(value)
    setBusy(false)
    if (saved) onDone()
  }
  return (
    <div ref={box} className="mf-line-comment mf-line-comment--draft" role="group" aria-label={`Comment on ${lineName(draft).toLowerCase()}`}>
      <div className="mf-line-comment__head">
        <span className="mf-line-comment__where">{lineName(draft)}</span>
      </div>
      {draft.quote.trim() && <code className="mf-line-comment__quote">{draft.quote.trim()}</code>}
      <TextField
        ref={field}
        draftKey={draft.draftKey}
        store={drafts}
        initialValue={draft.editing?.body}
        className="mf-line-comment__field"
        placeholder="What about this line?"
        aria-label={`Comment on ${lineName(draft).toLowerCase()}`}
        rows={2}
        maxHeight={220}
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
        <span className="mf-line-comment__hint">Enter saves</span>
        <Button variant="ghost" size="sm" onClick={() => (state.cancel(), onDone())}>Discard</Button>
        <Button variant="primary" size="sm" disabled={busy || !text.trim()} onClick={() => void save(field.current?.getValue() ?? text)}>Save</Button>
      </div>
    </div>
  )
}

export function LineComments({ state, drafts, own, onShow, onDone, onDelete }: LineCommentsProps) {
  const { items, draft, active, error } = state
  const box = useRef<HTMLElement>(null)
  useEffect(() => {
    if (active) box.current?.querySelector(`[data-comment="${CSS.escape(active)}"]`)?.scrollIntoView?.({ block: "nearest" })
  }, [active])
  if (!items.length && !draft && !error) return null
  // The one being written sits where it will be once saved.
  const before = draft && !draft.editing ? items.filter((i) => i.row !== undefined && i.row <= (draft.row ?? Infinity)).length : -1
  const editor = draft && <Editor key="editor" draft={draft} state={state} drafts={drafts} onDone={onDone} />
  const cards = items.map((item) => {
    if (draft?.editing && draft.editing.id === item.own?.id) return editor
    const open = Boolean(item.own && !item.own.sentAt)
    return (
      <article key={item.key} data-comment={item.key} className={cx("mf-line-comment", item.key === active && "is-active")} aria-label={`Comment ${item.n}`}>
        <div className="mf-line-comment__head">
          <span className={cx("mf-line-comment__n", !open && "mf-line-comment__n--fixed")} aria-hidden="true">{item.n}</span>
          {item.row === undefined
            ? <span className="mf-line-comment__where">{lineName(item)}</span>
            : <button type="button" className="mf-line-comment__where" title="Show it in the diff" onClick={() => onShow(item)}>{lineName(item)}</button>}
          {item.by && <span>@{item.by}</span>}
          {item.own?.sentAt && <span>Posted</span>}
          {open && (
            <span className="mf-line-comment__actions">
              <Button variant="ghost" size="sm" aria-label={`Edit comment ${item.n}`} onClick={() => state.edit(item)}>Edit</Button>
              <Button variant="ghost" size="sm" aria-label={`Delete comment ${item.n}`} onClick={() => onDelete(item)}>Delete</Button>
            </span>
          )}
        </div>
        {item.quote?.trim() && <code className="mf-line-comment__quote">{item.quote.trim()}</code>}
        <div className="mfc-plain mf-line-comment__body">{item.body}</div>
        {item.row === undefined && <div className="mf-line-comment__hint">This code has changed since{open && !own ? ". The comment goes into the text of your review" : ""}.</div>}
      </article>
    )
  })
  if (before >= 0) cards.splice(before, 0, editor!)
  return (
    <section ref={box} className="mf-line-comments" aria-label="Comments on lines">
      {cards}
      {error && <div className="mfc-state mfc-error" role="alert">{error}</div>}
      {items.some((i) => i.own && !i.own.sentAt) && <div className="mf-line-comment__hint">{own ? "Your colleagues get these with the context you upload." : "Only you see these until you submit your review."}</div>}
    </section>
  )
}
