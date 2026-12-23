/**
 * The comments on lines of the file on screen: the person's own, what is on the pull request already,
 * and what its author left in their context. One is written at a time. Moving on keeps it: nothing that was
 * typed is thrown away, and nothing is sent before the review is.
 */
import { diffLines, hostLine, placeComment, toAppError, type AppError, type CoreClient, type DiffLine, type HostThread, type LineComment, type PRView } from "@meatfirewall/shared"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useEvent, useQuery } from "../../bridge/index.tsx"
import type { DraftStore } from "../chat/index.ts"
import type { DiffComments, DiffPin } from "../diff/index.ts"

export interface LineItem {
  key: string
  /** The number on its pin. */
  n: number
  /** Who wrote it, when that was not the person here. */
  by?: string
  side: LineComment["side"]
  /** Null for one about the whole file. */
  line: number | null
  quote?: string
  body: string
  /** Its row in the diff. Undefined when the code it was about is no longer there. */
  row?: number
  /** Set for the person's own. */
  own?: LineComment
  /** Set for a conversation on the pull request itself. `body` is what it starts with. */
  thread?: HostThread
}

export interface LineDraft {
  prId: string
  path: string
  side: LineComment["side"]
  line: number
  quote: string
  row?: number
  /** Set when it rewords a comment that is already there. */
  editing?: LineComment
  /** Where the text is kept while it is typed. */
  draftKey: string
}

export interface LineCommentsState {
  items: LineItem[]
  /** Conversations on this file that were settled on the pull request. They have no pin. */
  resolved: HostThread[]
  /** What was said about the pull request as a whole. */
  general: HostThread[]
  /** The conversations on the pull request could not be read, or only from an earlier time. */
  imported: { error: AppError | undefined; stale: boolean; unjudged: boolean; retry(): void }
  /** How much was said there: changes with every new comment. */
  said: number
  draft: LineDraft | null
  /** The one last opened or saved. */
  active: string | null
  error: string | null
  /** For the diff pane. */
  diff: DiffComments
  edit(item: LineItem): void
  save(text: string): Promise<boolean>
  cancel(): void
  remove(item: LineItem): Promise<void>
  /** Puts back a comment that was just deleted. */
  restore(comment: LineComment): Promise<void>
  setActive(key: string | null): void
}

export const where = (side: LineComment["side"], line: number | null) => (line === null ? "whole file" : `${side === "old" ? "removed line" : "line"} ${line}`)

const NONE: readonly HostThread[] = []
const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim()

export function useLineComments({ core, prId, path, diff, context, drafts, onStart, onOpen }: {
  core: CoreClient
  prId: string | null
  path: string | null
  /** The diff on screen. Null while there is none. */
  diff: string | null
  context: PRView["remoteContext"] | undefined
  drafts: DraftStore
  /** A comment is about to be written: bring the sidebar up. */
  onStart(): void
  /** A pin was clicked. */
  onOpen(key: string): void
}): LineCommentsState {
  const query = useQuery("comments.list", { prId: prId ?? "" }, { enabled: Boolean(prId) })
  const host = useQuery("comments.imported", { prId: prId ?? "" }, { enabled: Boolean(prId) })
  useEvent("comments.changed", (e) => e.prId === prId && (void query.refetch(), void host.refetch()))
  // Served from the core's cache, unless it is old or the person refreshed.
  useEvent("pr.updated", (e) => e.prId === prId && void host.refetch())

  const lines = useMemo(() => (diff ? diffLines(diff) : []), [diff])
  const byRow = useMemo(() => new Map(lines.map((l) => [l.row, l])), [lines])

  const own = query.data?.comments
  const threads = host.data?.threads ?? NONE
  const here = useMemo(() => threads.filter((t) => t.path !== null && t.path === path), [threads, path])
  const resolved = useMemo(() => here.filter((t) => t.resolved), [here])
  const general = useMemo(() => threads.filter((t) => t.path === null), [threads])
  const items = useMemo(() => {
    // Once posted, a comment comes back with its replies. That one is shown, not both.
    const back = (side: string, body: string, by?: string) =>
      here.some((t) => t.side === side && same(t.comments[0]!.body, body) && (!by || t.comments[0]!.author.toLowerCase() === by.toLowerCase()))
    const all: Omit<LineItem, "n">[] = [
      ...(own ?? []).filter((c) => c.prId === prId && c.path === path && !(c.sentAt && back(c.side, c.sentBody ?? c.body))).map((c) => ({ key: c.id, side: c.side, line: c.line, quote: c.quote, body: c.body, own: c })),
      ...(context?.comments ?? []).filter((c) => c.path === path && !back(c.side, c.body, context!.author)).map((c, i) => ({ key: `author-${i}`, by: context!.author, side: c.side, line: c.line, quote: c.quote, body: c.body })),
    ]
    const placed = all.map((item) => {
      const at = placeComment(lines, { ...item, line: item.line! })
      return { ...item, row: at?.row, line: at?.line ?? item.line }
    })
    for (const t of here) {
      if (t.resolved) continue
      const at = t.outdated || t.line === null ? undefined : hostLine(lines, { side: t.side, line: t.line })
      placed.push({ key: `host-${t.id}`, by: t.comments[0]!.author, side: at?.side ?? t.side, line: at?.line ?? t.line, quote: at?.text, body: t.comments[0]!.body, row: at?.row, thread: t })
    }
    return placed
      .sort((a, b) => (a.row ?? Infinity) - (b.row ?? Infinity) || 0)
      .map((item, i): LineItem => ({ ...item, n: i + 1 }))
  }, [own, here, context, prId, path, lines])

  const [draft, setDraft] = useState<LineDraft | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef({ draft, items })
  latest.current = { draft, items }

  const refetch = query.refetch
  const store = useCallback(
    async (d: LineDraft, text: string): Promise<boolean> => {
      const body = text.trim()
      try {
        if (body && body !== d.editing?.body) {
          const { comment } = await core.call("comments.save", { prId: d.prId, path: d.path, id: d.editing?.id, side: d.side, line: d.line, quote: d.quote, body })
          setActive(comment.id)
          await refetch()
        }
        // Only now, so that a failed save loses nothing.
        if ((drafts.get(d.draftKey) ?? "").trim() === body) drafts.remove(d.draftKey)
        setError(null)
        return true
      } catch (err) {
        setError(`Comment on ${where(d.side, d.line)} was not saved: ${toAppError(err).message}`)
        return false
      }
    },
    [core, drafts, refetch],
  )

  /** Keeps what was typed so far, then makes room for something else. */
  const settle = useCallback(() => {
    const d = latest.current.draft
    if (!d) return
    latest.current.draft = null
    setDraft(null)
    void store(d, drafts.get(d.draftKey) ?? "")
  }, [drafts, store])

  // Another file or pull request.
  useEffect(
    () => () => {
      settle()
      setActive(null)
      setError(null)
    },
    [prId, path, settle],
  )

  const begin = useCallback(
    (next: LineDraft) => {
      if (latest.current.draft?.draftKey !== next.draftKey) settle()
      latest.current.draft = next
      // A new object even for the same line: the field takes the focus again.
      setDraft({ ...next })
    },
    [settle],
  )

  const callbacks = useRef({ onStart, onOpen })
  callbacks.current = { onStart, onOpen }

  const edit = useCallback(
    (item: LineItem) => {
      if (!item.own || item.own.sentAt) return
      callbacks.current.onStart()
      setActive(item.key)
      begin({ prId: item.own.prId, path: item.own.path, side: item.side, line: item.line ?? item.own.line, quote: item.own.quote, row: item.row, editing: item.own, draftKey: `line:${item.key}` })
    },
    [begin],
  )

  const start = useCallback(
    (line: DiffLine) => {
      if (!prId || !path) return
      // One's own comment on that line is continued, not doubled.
      const there = latest.current.items.find((i) => i.row === line.row && i.own && !i.own.sentAt)
      if (there) return edit(there)
      callbacks.current.onStart()
      setActive(null)
      begin({ prId, path, side: line.side, line: line.line, quote: line.text, row: line.row, draftKey: `line:${prId}:${path}:${line.side}:${line.line}` })
    },
    [prId, path, begin, edit],
  )

  const save = useCallback(
    async (text: string) => {
      const d = latest.current.draft
      if (!d) return true
      const saved = await store(d, text)
      if (saved && latest.current.draft?.draftKey === d.draftKey) {
        latest.current.draft = null
        setDraft(null)
      }
      return saved
    },
    [store],
  )

  const cancel = useCallback(() => {
    const d = latest.current.draft
    if (d) drafts.remove(d.draftKey)
    latest.current.draft = null
    setDraft(null)
    setError(null)
  }, [drafts])

  const run = useCallback(
    async (what: string, work: () => Promise<unknown>) => {
      try {
        await work()
        await refetch()
        setError(null)
      } catch (err) {
        setError(`${what}: ${toAppError(err).message}`)
      }
    },
    [refetch],
  )
  const remove = useCallback((item: LineItem) => run("The comment was not deleted", () => core.call("comments.delete", { prId: item.own!.prId, id: item.own!.id })), [core, run])
  const restore = useCallback(
    (c: LineComment) => run("The comment could not be put back", () => core.call("comments.save", { prId: c.prId, path: c.path, side: c.side, line: c.line, quote: c.quote, body: c.body })),
    [core, run],
  )

  const pins = useMemo(() => {
    const out = new Map<number, DiffPin>()
    for (const i of items) {
      if (i.row === undefined || out.has(i.row)) continue
      const more = items.filter((x) => x.row === i.row).length - 1
      out.set(i.row, {
        key: i.key, n: i.n, fixed: Boolean(i.by || i.own?.sentAt), active: i.key === active,
        label: `Comment ${i.n}${i.by ? ` by @${i.by}` : ""} on ${where(i.side, i.line)}${more ? `, and ${more} more` : ""}: ${i.body.slice(0, 120)}`,
      })
    }
    if (draft?.row !== undefined && !draft.editing) out.set(draft.row, { key: "draft", fixed: false, active: true, label: `The comment you are writing on ${where(draft.side, draft.line)}` })
    return out
  }, [items, active, draft])

  const open = useCallback((key: string) => {
    if (key !== "draft") setActive(key)
    else if (latest.current.draft) setDraft({ ...latest.current.draft })
    callbacks.current.onOpen(key)
  }, [])
  const forDiff = useMemo<DiffComments>(() => ({ lines: byRow, pins, onComment: start, onOpen: open }), [byRow, pins, start, open])

  const { error: unread, refetch: reread } = host
  const said = useMemo(() => threads.reduce((n, t) => n + t.comments.length, 0), [threads])
  const stale = host.data?.stale ?? false
  const unjudged = host.data?.unjudged ?? false
  const imported = useMemo(() => ({ error: unread, stale, unjudged, retry: () => void reread() }), [unread, stale, unjudged, reread])

  return { items, resolved, general, imported, said, draft, active, error, diff: forDiff, edit, save, cancel, remove, restore, setActive }
}
