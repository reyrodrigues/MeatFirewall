/** ⌘K: files, text in this PR, pull requests, actions and settings in one list. */
import { toAppError, type FileRow, type PRSummary, type SearchHit } from "@meatfirewall/shared"
import { Fragment, memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useCore } from "../bridge/index.tsx"
import { keyLabel } from "../platform.ts"

export interface SearchAction { name: string; keys?: string; run(): void }

export interface SearchPaletteProps {
  /** Null while no PR is loaded: its text cannot be searched then. */
  prId: string | null
  files: readonly FileRow[]
  /** Review order, which is also the order files are listed in. */
  order: readonly string[]
  prs: readonly PRSummary[]
  own: boolean
  actions: readonly SearchAction[]
  onClose(): void
  onOpenFile(path: string): void
  onOpenPr(prId: string): void
  onOpenSettings(section: string): void
  onOpenHit(hit: SearchHit): void
}

const SETTINGS: [string, string][] = [["models", "Models"], ["review", "Review"], ["agents", "Agents"], ["account", "GitHub & Account"], ["privacy", "Data & Privacy"], ["general", "General"]]
const DELAY_MS = 120
/** One letter is in almost every line. */
const MIN_TEXT = 2

interface Item { id: string; group: string; body: ReactNode; aside?: ReactNode; run(): void }

const has = (text: string, terms: string[]) => terms.every((t) => text.toLowerCase().includes(t))

/** `text` with every match of `regex` marked. */
const Marked = memo(function Marked({ text, regex }: { text: string; regex: RegExp | null }) {
  if (!regex) return text
  const parts = text.split(regex)
  return parts.map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))
})

/** Best first: the name starts with it, then the name has it, then the folders do. */
function rankFiles(files: readonly FileRow[], order: readonly string[], terms: string[]): FileRow[] {
  const place = new Map(order.map((p, i) => [p, i]))
  const scored: { file: FileRow; score: number; orderIdx: number }[] = []
  for (const f of files) {
    if (!has(f.path, terms)) continue
    const name = f.path.slice(f.path.lastIndexOf("/") + 1).toLowerCase()
    const score = !terms.length ? 0 : name.startsWith(terms[0]!) ? 0 : has(name, terms) ? 1 : 2
    scored.push({ file: f, score, orderIdx: place.get(f.path) ?? 1e6 })
  }
  scored.sort((a, b) => a.score - b.score || a.orderIdx - b.orderIdx)
  return scored.map((s) => s.file)
}

export function SearchPalette(props: SearchPaletteProps) {
  const { prId, files, order, prs, own, actions, onClose } = props
  const core = useCore()
  const listId = useId()
  const [text, setText] = useState("")
  const [at, setAt] = useState(0)
  const [found, setFound] = useState<{ query: string; hits: SearchHit[]; more: boolean; noDiff: boolean; error?: string } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const opener = useRef(document.activeElement)
  /** What was picked decides where the keyboard goes. Closing without picking gives it back. */
  const picked = useRef(false)

  const query = text.trim()
  const terms = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query])
  const wantsText = Boolean(prId) && query.length >= MIN_TEXT

  useEffect(() => {
    input.current?.focus()
    return () => {
      if (!picked.current && opener.current instanceof HTMLElement) opener.current.focus()
    }
  }, [])

  useEffect(() => {
    if (!prId || !wantsText) return setFound(null)
    let stale = false
    const timer = setTimeout(() => {
      core.call("search.pr", { prId, query }).then(
        (r) => !stale && setFound({ query, ...r }),
        (err) => !stale && setFound({ query, hits: [], more: false, noDiff: false, error: toAppError(err).message }),
      )
    }, DELAY_MS)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [core, prId, query, wantsText])

  // The last answer stays up while the next one is on its way, so the list does not blink.
  const hits = wantsText ? (found?.hits ?? []) : []
  const waiting = wantsText && found?.query !== query
  const highlightRe = useMemo(
    () => (query ? new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi") : null),
    [query],
  )
  const mark = (value: string) => <Marked text={value} regex={highlightRe} />

  const items = useMemo<Item[]>(() => {
    const act = (list: readonly SearchAction[]): Item[] =>
      list.filter((a) => has(a.name, terms)).map((a) => ({ id: `do:${a.name}`, group: "Actions", body: mark(a.name), aside: a.keys && <kbd className="mf-kbd">{keyLabel(a.keys)}</kbd>, run: a.run }))
    const file = (f: FileRow): Item => ({
      id: `file:${f.path}`,
      group: "Files",
      body: <span className="mono">{mark(f.path)}</span>,
      aside: f.lowTouch ? "No review needed" : f.verdict && !f.verdictStale ? (f.verdict.verdict === "changes" ? (own ? "Flagged" : "Changes") : own ? "Checked" : "Approved") : "To do",
      run: () => props.onOpenFile(f.path),
    })
    const hit = (h: SearchHit, i: number): Item => ({
      id: `hit:${i}:${h.path}:${h.row ?? h.messageId ?? ""}`,
      group: h.kind === "diff" ? "In the diff" : h.kind === "brief" ? "In briefs" : "In comments",
      body: (
        <>
          <span className={h.kind === "diff" ? "app-search__line mono" : "app-search__line"} data-change={h.change}>
            {h.change === "add" ? "+ " : h.change === "del" ? "− " : ""}
            {mark(h.text)}
          </span>
          <span className="app-search__where">
            {h.path}
            {h.line !== undefined && `:${h.line}`}
            {h.chunkIndex !== undefined && ` · chunk ${h.chunkIndex + 1}`}
            {h.role && ` · ${h.role === "user" ? "you" : "MeatFirewall"}`}
          </span>
        </>
      ),
      run: () => props.onOpenHit(h),
    })
    const pr = (p: PRSummary): Item => ({ id: `pr:${p.id}`, group: "Pull requests", body: mark(`${p.repo} #${p.number}${p.title ? ` ${p.title}` : ""}`), run: () => props.onOpenPr(p.id) })
    const others = prs.filter((p) => p.id !== prId)

    if (!terms.length) return [...rankFiles(files, order, []).filter((f) => !f.lowTouch && (!f.verdict || f.verdictStale)).slice(0, 5).map(file), ...act(actions), ...others.slice(0, 5).map(pr)]
    return [
      ...rankFiles(files, order, terms).slice(0, 8).map(file),
      ...act(actions),
      ...others.filter((p) => has(`${p.owner}/${p.repo} #${p.number} ${p.title ?? ""}`, terms)).slice(0, 5).map(pr),
      ...SETTINGS.filter(([, name]) => has(`${name} settings`, terms)).map(([id, name]): Item => ({ id: `set:${id}`, group: "Settings", body: mark(name), run: () => props.onOpenSettings(id) })),
      ...hits.map(hit),
    ]
  }, [terms, files, order, prs, prId, hits, actions, highlightRe, own])

  const active = Math.min(at, items.length - 1)
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" })
  }, [active, items])

  const pick = (item: Item | undefined) => {
    if (!item) return
    picked.current = true
    onClose()
    // After this has gone, so that what it opens can take the keyboard.
    setTimeout(item.run)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const last = items.length - 1
    const to = { ArrowDown: active >= last ? 0 : active + 1, ArrowUp: active <= 0 ? last : active - 1, PageDown: Math.min(active + 8, last), PageUp: Math.max(active - 8, 0) }[e.key]
    if (to !== undefined) setAt(to)
    else if (e.key === "Enter") pick(items[active])
    else if (e.key === "Escape") onClose()
    // Everything is in the one field and its list, so there is nowhere to tab to.
    else if (e.key !== "Tab") return
    e.preventDefault()
    e.stopPropagation()
  }

  const status = !query
    ? ""
    : found?.error && !waiting
      ? `The text of this pull request could not be searched: ${found.error}`
      : waiting && !items.length
        ? "Searching…"
        : !items.length
          ? "No matches. Well hidden, or not in this pull request."
          : `${items.length} ${items.length === 1 ? "result" : "results"}${found?.more ? ", and more. Type more to narrow it down." : ""}${found?.noDiff ? " The diff is not available, so it was not searched." : ""}`

  return createPortal(
    <div
      className="mf-modal-backdrop app-search-backdrop"
      onMouseDown={(e) => {
        e.preventDefault()
        if (e.target === e.currentTarget) onClose()
        else input.current?.focus()
      }}
    >
      <div className="app-search" role="dialog" aria-modal="true" aria-label="Search">
        <input
          ref={input}
          className="app-search__input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={items[active] ? `${listId}-${active}` : undefined}
          aria-autocomplete="list"
          aria-label="Search files, code, briefs, chat and actions"
          placeholder="Search files, code, briefs, chat and actions"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={200}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setAt(0)
          }}
          onKeyDown={onKeyDown}
          onMouseDown={(e) => e.stopPropagation()}
        />
        <div className="app-search__list" id={listId} role="listbox" aria-label="Results" ref={list}>
          {items.map((item, i) => (
            <Fragment key={item.id}>
              {item.group !== items[i - 1]?.group && <div className="app-search__group" role="presentation">{item.group}</div>}
              <div className="app-search__item" role="option" id={`${listId}-${i}`} aria-selected={i === active} onMouseMove={() => i !== active && setAt(i)} onClick={() => pick(item)}>
                <span className="app-search__body">{item.body}</span>
                {item.aside && <span className="app-search__aside">{item.aside}</span>}
              </div>
            </Fragment>
          ))}
        </div>
        <div className="app-search__status" role="status">{status || "↑ ↓ to choose, Enter to open, Esc to close"}</div>
      </div>
    </div>,
    document.body,
  )
}
