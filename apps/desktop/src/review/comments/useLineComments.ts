/**
 * The comments on lines of the file on screen: the person's own, what is on the pull request already,
 * and what its author left in their context. One is written at a time. Moving on keeps it: nothing that was
 * typed is thrown away, and nothing is sent before the review is.
 */
import {
  commentRange,
  diffLines,
  fileLines,
  hostLine,
  lineName,
  nearestLine,
  outsideLine,
  placeRange,
  toAppError,
  type AppError,
  type CoreClient,
  type DiffLine,
  type HostThread,
  type LineComment,
  type PRView,
} from "@meatfirewall/shared"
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
  /** The first line, for one about several. */
  startLine?: number
  quote?: string
  body: string
  /** Its row in the diff. Undefined when the code it was about is no longer there. */
  row?: number
  /** All of its rows. */
  rows?: number[]
  /** The line of the diff it goes through, when it is about lines that the diff leaves out. */
  through?: number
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
  startLine?: number
  quote: string
  row?: number
  rows?: number[]
  through?: number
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
  /** The file is being read to find lines that are not in the diff. */
  reading: boolean
  /** Compares two rows by their place in the file, also where the diff leaves them out. */
  order(a: number | undefined, b: number | undefined): number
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

export const where = (at: Pick<LineItem, "side" | "line" | "startLine">) =>
  at.line === null ? "whole file" : lineName({ ...at, line: at.line })

const textOf = (range: readonly DiffLine[]) => range.map((l) => l.text).join("\n")
/** A pin goes on the last line, as on GitHub. */
const on = (range: readonly DiffLine[]) => {
  const last = range.at(-1)!
  return {
    side: last.side,
    line: last.line,
    startLine: range.length > 1 ? range[0]!.line : undefined,
    row: last.row,
    rows: range.map((l) => l.row),
  }
}

/** GitHub's link to the lines, as the posted comment has it. See aboutLines in the core. */
const linkTo = (at: Pick<LineComment, "line" | "startLine">) => `#L${at.startLine ?? at.line}${at.startLine ? `-L${at.line}` : ""}\n`

const NONE: readonly HostThread[] = []
const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim()

export function useLineComments({
  core,
  prId,
  path,
  headSha,
  diff,
  context,
  drafts,
  onStart,
  onOpen,
}: {
  core: CoreClient
  prId: string | null
  path: string | null
  headSha: string | undefined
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
  // Only when a comment is on no line of the diff. It may be on another line of the file.
  const astray = useMemo(
    () =>
      lines.length > 0 &&
      [...(own ?? []).filter((c) => !c.sentAt), ...(context?.comments ?? [])].some(
        (c) => c.path === path && c.side === "new" && !placeRange(lines, c),
      ),
    [own, context, path, lines],
  )
  const file = useQuery(
    "files.text",
    { prId: prId ?? "", path: path ?? "", headSha: headSha ?? "" },
    { enabled: Boolean(astray && prId && path && headSha) },
  )
  const text = file.data?.text
  const whole = useMemo(() => (text ? fileLines(text, lines) : null), [text, lines])
  const order = useCallback(
    (a: number | undefined, b: number | undefined) => {
      const place = (row: number | undefined): [number, number] => {
        const line = row === undefined ? undefined : outsideLine(row)
        if (line === undefined) return [row ?? Infinity, Infinity]
        // Before the first line of the diff that comes after it.
        return [lines.find((l) => l.side === "new" && l.line > line)?.row ?? Number.MAX_VALUE, line]
      }
      const [x, y] = [place(a), place(b)]
      return x[0] === y[0] ? (x[1] === y[1] ? 0 : x[1] - y[1]) : x[0] - y[0]
    },
    [lines],
  )
  const items = useMemo(() => {
    // Once posted, a comment comes back with its replies. That one is shown, not both.
    const back = (side: string, body: string, by?: string) =>
      here.some(
        (t) => t.side === side && same(t.comments[0]!.body, body) && (!by || t.comments[0]!.author.toLowerCase() === by.toLowerCase()),
      )
    const all: Omit<LineItem, "n">[] = [
      ...(own ?? [])
        .filter((c) => c.prId === prId && c.path === path && !(c.sentAt && back(c.side, c.sentBody ?? c.body)))
        .map((c) => ({ key: c.id, side: c.side, line: c.line, startLine: c.startLine, quote: c.quote, body: c.body, own: c })),
      ...(context?.comments ?? [])
        .filter(
          (c) =>
            c.path === path &&
            !back(c.side, c.body, context!.author) &&
            !here.some(
              (t) =>
                same(t.comments[0]!.author, context!.author) &&
                t.comments[0]!.body.replace(/\r/g, "").split("\n\n")[0]!.concat("\n").endsWith(linkTo(c)),
            ),
        )
        .map((c, i) => ({
          key: `author-${i}`,
          by: context!.author,
          side: c.side,
          line: c.line,
          startLine: c.startLine,
          quote: c.quote,
          body: c.body,
        })),
    ]
    const placed = all.map((item) => {
      const at = placeRange(lines, { ...item, line: item.line! })
      if (at) return { ...item, ...on(at) }
      const outside = whole && item.side === "new" ? placeRange(whole, { ...item, line: item.line! }) : undefined
      return outside
        ? { ...item, ...on(outside), through: nearestLine(lines, { line: outside.at(-1)!.line, startLine: outside[0]!.line })?.line }
        : item
    })
    for (const t of here) {
      if (t.resolved) continue
      const at = t.outdated || t.line === null ? undefined : hostLine(lines, { side: t.side, line: t.line })
      const range = at && t.startLine ? placeRange(lines, { side: t.side, line: t.line!, startLine: t.startLine }) : undefined
      placed.push({
        key: `host-${t.id}`,
        by: t.comments[0]!.author,
        side: at?.side ?? t.side,
        line: at?.line ?? t.line,
        startLine: t.startLine,
        quote: at?.text,
        body: t.comments[0]!.body,
        row: at?.row,
        ...(range ? { ...on(range), quote: textOf(range) } : {}),
        thread: t,
      })
    }
    return placed.sort((a, b) => order(a.row, b.row)).map((item, i): LineItem => ({ ...item, n: i + 1 }))
  }, [own, here, context, prId, path, lines, whole, order])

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
          const { comment } = await core.call("comments.save", {
            prId: d.prId,
            path: d.path,
            id: d.editing?.id,
            side: d.side,
            line: d.line,
            startLine: d.startLine,
            quote: d.quote,
            body,
          })
          setActive(comment.id)
          await refetch()
        }
        // Only now, so that a failed save loses nothing.
        if ((drafts.get(d.draftKey) ?? "").trim() === body) drafts.remove(d.draftKey)
        setError(null)
        return true
      } catch (err) {
        setError(`Comment on ${where(d)} was not saved: ${toAppError(err).message}`)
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
      begin({
        prId: item.own.prId,
        path: item.own.path,
        side: item.side,
        line: item.line ?? item.own.line,
        startLine: item.startLine,
        quote: item.own.quote,
        row: item.row,
        rows: item.rows,
        through: item.through,
        editing: item.own,
        draftKey: `line:${item.key}`,
      })
    },
    [begin],
  )

  const start = useCallback(
    (picked: readonly DiffLine[]) => {
      const range = commentRange(picked)
      if (!prId || !path || !range.length) return
      const at = on(range)
      // One's own comment on the same lines is continued, not doubled. A single line continues any that ends there.
      const there = latest.current.items.find(
        (i) => i.row === at.row && (!at.startLine || i.startLine === at.startLine) && i.own && !i.own.sentAt,
      )
      if (there) return edit(there)
      callbacks.current.onStart()
      setActive(null)
      const through = range.some((l) => outsideLine(l.row) !== undefined)
        ? nearestLine(lines, { line: at.line, startLine: at.startLine })?.line
        : undefined
      begin({
        prId,
        path,
        ...at,
        through,
        quote: textOf(range),
        draftKey: `line:${prId}:${path}:${at.side}:${at.startLine ? `${at.startLine}-` : ""}${at.line}`,
      })
    },
    [prId, path, lines, begin, edit],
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
  const remove = useCallback(
    (item: LineItem) => run("The comment was not deleted", () => core.call("comments.delete", { prId: item.own!.prId, id: item.own!.id })),
    [core, run],
  )
  const restore = useCallback(
    (c: LineComment) =>
      run("The comment could not be put back", () =>
        core.call("comments.save", {
          prId: c.prId,
          path: c.path,
          side: c.side,
          line: c.line,
          startLine: c.startLine,
          quote: c.quote,
          body: c.body,
        }),
      ),
    [core, run],
  )

  const pins = useMemo(() => {
    const out = new Map<number, DiffPin>()
    for (const i of items) {
      if (i.row === undefined || out.has(i.row)) continue
      const more = items.filter((x) => x.row === i.row).length - 1
      out.set(i.row, {
        key: i.key,
        n: i.n,
        fixed: Boolean(i.by || i.own?.sentAt),
        active: i.key === active,
        label: `Comment ${i.n}${i.by ? ` by @${i.by}` : ""} on ${where(i)}${more ? `, and ${more} more` : ""}: ${i.body.slice(0, 120)}`,
      })
    }
    if (draft?.row !== undefined && !draft.editing)
      out.set(draft.row, { key: "draft", fixed: false, active: true, label: `The comment you are writing on ${where(draft)}` })
    return out
  }, [items, active, draft])

  const open = useCallback((key: string) => {
    if (key !== "draft") setActive(key)
    else if (latest.current.draft) setDraft({ ...latest.current.draft })
    callbacks.current.onOpen(key)
  }, [])
  const noted = useMemo(() => {
    const rows = draft?.rows ?? items.find((i) => i.key === active)?.rows
    return rows && rows.length > 1 ? new Set(rows) : undefined
  }, [draft, items, active])
  const forDiff = useMemo<DiffComments>(
    () => ({ lines: byRow, pins, noted, onComment: start, onOpen: open }),
    [byRow, pins, noted, start, open],
  )

  const { error: unread, refetch: reread } = host
  const said = useMemo(() => threads.reduce((n, t) => n + t.comments.length, 0), [threads])
  const stale = host.data?.stale ?? false
  const unjudged = host.data?.unjudged ?? false
  const imported = useMemo(() => ({ error: unread, stale, unjudged, retry: () => void reread() }), [unread, stale, unjudged, reread])

  return {
    items,
    resolved,
    general,
    imported,
    said,
    draft,
    reading: file.loading,
    order,
    active,
    error,
    diff: forDiff,
    edit,
    save,
    cancel,
    remove,
    restore,
    setActive,
  }
}
