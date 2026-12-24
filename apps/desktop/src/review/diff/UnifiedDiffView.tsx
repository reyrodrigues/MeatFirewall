import { countHiddenUnicode, outsideLine, splitHiddenUnicode, type BriefStep, type DiffLine } from "@meatfirewall/shared"
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type MutableRefObject,
  type Ref,
} from "react"
import { cx } from "../../components"
import { moveFrom, type DiffComments, type DiffMove, type DiffMover, type DiffPin } from "./cursor"
import { MORE_LINES, reveal, withContext, type DiffGap, type More, type Shown } from "./context"
import type { FileText } from "./fileText"
import type { LineSelection } from "./selection"
import { isRowInRanges, tokenizeCode, type DiffDisplayRow } from "./parseDiff"

const LINE_HEIGHT = 20
const HUNK_HEIGHT = 28
const OVERSCAN = 18
const DEFAULT_VIEWPORT_HEIGHT = 600
/** Kept free around the line cursor. More below, where the autopilot bar floats. */
const ROOM_ABOVE = LINE_HEIGHT * 3
const ROOM_BELOW = 96
const SIDEWAYS = 80
/** Lines longer than this are truncated in the viewport until expanded, so a single-line blob never freezes rendering. */
const MAX_DISPLAY_LINE = 4_000

export interface UnifiedDiffViewProps {
  rows: DiffDisplayRow[]
  filePath?: string
  activeStep?: BriefStep | null
  className?: string
  "aria-label"?: string
  mover?: Ref<DiffMover>
  comments?: DiffComments
  /** Told which lines are selected. */
  selection?: LineSelection
  /** The rest of the file, to show more of it around the diff. Without it there is nothing to show. */
  file?: FileText
  /** The rows are the whole file: one column of numbers. */
  full?: boolean
  /** The line of the file at the top. Read when the view appears, so that another view of the file starts there. */
  place?: MutableRefObject<number | null>
}

/** Shows more of the file, from the heading of a part of the diff. */
function GapButtons({ gap, busy, onMore }: { gap: DiffGap; busy: boolean; onMore(gap: DiffGap, more: More): void }) {
  const { size, up, down, from } = gap
  const few = size !== null && size <= MORE_LINES
  const button = (more: More, text: string, label: string) => (
    <button
      type="button"
      className="mf-gap-btn"
      disabled={busy}
      aria-label={label}
      title={label}
      onClick={(e) => (e.stopPropagation(), onMore(gap, more))}
    >
      {text}
    </button>
  )
  const lines = (n: number) => `${n.toLocaleString("en-GB")} ${n === 1 ? "line" : "lines"}`
  if (few)
    return <span className="mf-gap">{button("all", `Show ${lines(size)}`, `Show the ${lines(size)} left out from line ${from}`)}</span>
  return (
    <span className="mf-gap">
      {down && button("down", `↓ ${MORE_LINES}`, `Show ${MORE_LINES} lines down from line ${from}`)}
      {up && button("up", `↑ ${MORE_LINES}`, `Show ${MORE_LINES} lines up from line ${from + size! - 1}`)}
      {button(
        "all",
        size === null ? "Rest of the file" : `All ${lines(size)}`,
        size === null ? "Show the rest of the file" : `Show the ${lines(size)} left out from line ${from}`,
      )}
    </span>
  )
}

const PinMark = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 15 4.6 11.4A6 6 0 1 1 11.4 11.4Z" fill="currentColor" />
  </svg>
)

/** Before the line numbers: the pin of a comment, or the button that starts one. */
function PinCell({
  line,
  pin,
  comments,
  onAdd,
}: {
  line: DiffLine | undefined
  pin: DiffPin | undefined
  comments: DiffComments
  onAdd(line: DiffLine): void
}) {
  return (
    <span className="mf-pin-cell">
      {pin ? (
        <button
          type="button"
          className={cx("mf-pin", pin.fixed && "mf-pin--fixed", pin.active && "mf-pin--active", pin.n === undefined && "mf-pin--draft")}
          aria-label={pin.label}
          title={pin.label}
          onClick={(e) => {
            e.stopPropagation()
            comments.onOpen(pin.key)
          }}
        >
          <PinMark />
          <span aria-hidden="true">{pin.n}</span>
        </button>
      ) : line ? (
        // Not a tab stop: there is one per line. The keyboard has A on the line cursor.
        <button
          type="button"
          className="mf-pin mf-pin--add"
          tabIndex={-1}
          aria-label={`Comment on ${line.side === "old" ? "removed line" : "line"} ${line.line}`}
          title="Comment on this line, or on the lines selected (A)"
          onClick={(e) => {
            e.stopPropagation()
            onAdd(line)
          }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M6 2v8M2 6h8" />
          </svg>
        </button>
      ) : null}
    </span>
  )
}

function rowHeight(row: DiffDisplayRow): number {
  return row.kind === "hunk" ? HUNK_HEIGHT : LINE_HEIGHT
}

function findOffsetIndex(offsets: number[], scrollTop: number): number {
  let lo = 0
  let hi = offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (offsets[mid]! <= scrollTop) lo = mid
    else hi = mid - 1
  }
  return lo
}

function renderWithMarkers(text: string, keyPrefix: string) {
  const parts = splitHiddenUnicode(text)
  if (parts.length === 1 && !parts[0]!.hidden) return text
  return parts.map((p, j) =>
    p.hidden ? (
      <span key={`${keyPrefix}-${j}`} className="mf-unicode-mark" title={`Hidden Unicode character ${p.text.slice(1, -1)}`}>
        {p.text}
      </span>
    ) : (
      p.text
    ),
  )
}

const HighlightedCode = memo(function HighlightedCode({ content, filePath }: { content: string; filePath?: string }) {
  const tokens = useMemo(() => tokenizeCode(content, filePath), [content, filePath])
  if (tokens.length === 0) return <> </>
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === "plain" ? (
          <span key={i}>{renderWithMarkers(tok.text, `p${i}`)}</span>
        ) : (
          <span key={i} className={`tok-${tok.kind}`}>
            {renderWithMarkers(tok.text, `t${i}`)}
          </span>
        ),
      )}
    </>
  )
})

export function UnifiedDiffView({
  rows: base,
  filePath,
  activeStep,
  className,
  "aria-label": ariaLabel = "Unified diff",
  mover,
  comments,
  selection,
  file,
  full = false,
  place,
}: UnifiedDiffViewProps) {
  const [shown, setShown] = useState<Shown>(() => new Map())
  const rows = useMemo(() => (file ? withContext(base, file.diff, file.lines, shown) : base), [base, file, shown])
  const more = (gap: DiffGap, by: More) => {
    setShown((s) => reveal(s, gap, by))
    file?.load()
  }
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT)

  // Precompute vertical offsets for variable-height rows (hunk headers vs code lines).
  const { offsets, totalHeight } = useMemo(() => {
    const offs = new Array<number>(rows.length)
    let y = 0
    for (let i = 0; i < rows.length; i++) {
      offs[i] = y
      y += rowHeight(rows[i]!)
    }
    return { offsets: offs, totalHeight: y }
  }, [rows])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const updateHeight = () => {
      const h = el.clientHeight
      if (h > 0) setViewportHeight(h)
    }
    updateHeight()
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(updateHeight)
      ro.observe(el)
      return () => ro.disconnect()
    }
    return undefined
  }, [])

  const scrollRaf = useRef<number | null>(null)
  const handleScroll = useCallback(() => {
    if (scrollRaf.current !== null) return
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null
      const el = scrollRef.current
      if (el) setScrollTop(el.scrollTop)
    })
  }, [])
  useEffect(
    () => () => {
      if (scrollRaf.current !== null) cancelAnimationFrame(scrollRaf.current)
    },
    [],
  )

  /** Null until a key moves it: people who scroll with a mouse never see it. */
  const [cursor, setCursor] = useState<number | null>(null)
  const cursorRef = useRef<number | null>(null)
  /** Where the cursor starts: the line the walkthrough or a search led to. */
  const startRef = useRef(0)
  /** The other end of the selected lines. Null while only the cursor's own line is meant. */
  const [anchor, setAnchor] = useState<number | null>(null)
  const [expandedLines, setExpandedLines] = useState<Set<number>>(() => new Set())
  const putCursor = (at: number | null) => {
    cursorRef.current = at
    setCursor(at)
  }
  const [from, to] = cursor === null ? [-1, -1] : [Math.min(cursor, anchor ?? cursor), Math.max(cursor, anchor ?? cursor)]
  const lines = comments?.lines
  /** A line that can be selected and commented on, also one that the diff leaves out. */
  const lineOf = useCallback(
    (r: DiffDisplayRow): DiffLine | [] =>
      lines?.get(r.rowIndex) ??
      (lines && r.newLine !== null && outsideLine(r.rowIndex) !== undefined
        ? { row: r.rowIndex, side: "new", line: r.newLine, other: r.oldLine ?? 0, text: r.content }
        : []),
    [lines],
  )
  const tellsSelection = useRef(false)
  useEffect(() => {
    // The views of other chunks have nothing to say about a selection that is not theirs.
    if (!selection || !lines || (from < 0 && !tellsSelection.current)) return
    tellsSelection.current = from >= 0
    selection.set(from < 0 ? [] : rows.slice(from, to + 1).flatMap(lineOf))
  }, [selection, lines, lineOf, rows, from, to])
  useEffect(() => () => void (tellsSelection.current && selection?.set([])), [selection])

  /**
   * Whole lines are selected by dragging over their numbers, or from the + of one, which then starts a comment
   * on them. Text is left alone.
   */
  const stopDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => stopDrag.current?.(), [])
  const dragLines = (e: MouseEvent<HTMLElement>, i: number) => {
    const target = e.target as Element
    const el = scrollRef.current
    if (!el || e.button !== 0 || !target.closest(".no, .sign, .mf-pin-cell") || target.closest(".mf-pin:not(.mf-pin--add)")) {
      // Shift would select text from wherever the last click was.
      if (e.shiftKey && cursor !== null) e.preventDefault()
      return
    }
    e.preventDefault()
    window.getSelection()?.removeAllRanges()
    el.focus({ preventScroll: true })
    const plus = target.closest(".mf-pin--add") !== null
    const start = e.shiftKey && cursor !== null ? (anchor ?? cursor) : i
    let end = i
    let y = e.clientY
    const take = () => {
      setAnchor(start === end ? null : start)
      putCursor(end)
    }
    // The + alone comments on what is selected already.
    if (!plus) take()
    const follow = () => {
      const now = findOffsetIndex(offsets, Math.max(0, y - el.getBoundingClientRect().top + el.scrollTop))
      if (now === end) return
      end = now
      take()
    }
    const move = (m: globalThis.MouseEvent) => {
      y = m.clientY
      follow()
    }
    const scroll = setInterval(() => {
      const box = el.getBoundingClientRect()
      const by = y < box.top ? y - box.top : y > box.bottom ? y - box.bottom : 0
      if (!by) return
      el.scrollTop += Math.max(-LINE_HEIGHT * 3, Math.min(LINE_HEIGHT * 3, by))
      y = Math.max(box.top - LINE_HEIGHT, Math.min(box.bottom + LINE_HEIGHT, y))
      follow()
    }, 40)
    const stop = () => {
      clearInterval(scroll)
      window.removeEventListener("mousemove", move)
      window.removeEventListener("mouseup", drop)
      stopDrag.current = null
    }
    const drop = () => {
      stop()
      if (!plus || start === end) return
      const picked = rows.slice(Math.min(start, end), Math.max(start, end) + 1).flatMap(lineOf)
      if (picked.length) comments?.onComment(picked)
    }
    stopDrag.current?.()
    stopDrag.current = stop
    window.addEventListener("mousemove", move)
    window.addEventListener("mouseup", drop)
  }

  /** Text dragged over with the mouse selects its lines. */
  const takeText = () => {
    const text = window.getSelection()
    if (!text || text.isCollapsed || !scrollRef.current) return
    const rowOf = (node: Node | null) => {
      const el = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-row-index]")
      return el && scrollRef.current!.contains(el) ? rows.findIndex((r) => r.rowIndex === Number(el.dataset.rowIndex)) : -1
    }
    const [start, end] = [rowOf(text.anchorNode), rowOf(text.focusNode)]
    if (start < 0 || end < 0) return
    setAnchor(start === end ? null : start)
    putCursor(end)
  }
  const before = useRef({ base, rows })
  useLayoutEffect(() => {
    const was = before.current
    before.current = { base, rows }
    if (was.base !== base) {
      startRef.current = 0
      setAnchor(null)
      setExpandedLines(new Set())
      setShown(new Map())
      return putCursor(null)
    }
    // More of the file is shown: the cursor stays on its line.
    if (was.rows === rows) return
    const now = (i: number | null) => {
      const row = i === null ? undefined : was.rows[i]
      const found = row ? rows.findIndex((r) => r.rowIndex === row.rowIndex) : -1
      return found < 0 ? null : found
    }
    startRef.current = now(startRef.current) ?? 0
    setAnchor(now)
    putCursor(now(cursorRef.current))
  }, [base, rows])

  const placed = useRef(place?.current ?? null)
  const startAtPlace = useEffectEvent(() => {
    const line = placed.current
    const el = scrollRef.current
    if (line === null || !el) return
    const at = rows.findIndex((r) => r.newLine !== null && r.newLine >= line)
    if (at < 0) return
    startRef.current = at
    el.scrollTop = offsets[at]!
    setScrollTop(offsets[at]!)
  })
  useLayoutEffect(() => startAtPlace(), [])
  useEffect(() => {
    if (!place || !rows.length) return
    const top = findOffsetIndex(offsets, scrollTop)
    place.current = rows.slice(top).find((r) => r.newLine !== null)?.newLine ?? place.current
  }, [place, rows, offsets, scrollTop])

  /** Like vim: a cursor that was scrolled out of sight comes back at the edge. */
  const inView = (el: HTMLElement) => {
    const height = el.clientHeight || viewportHeight
    const below = Math.min(ROOM_BELOW, height / 4)
    const top = findOffsetIndex(offsets, el.scrollTop + LINE_HEIGHT - 1)
    const bottom = Math.max(top, findOffsetIndex(offsets, el.scrollTop + height - below))
    return { height, below, from: Math.max(top, Math.min(bottom, cursorRef.current ?? startRef.current)) }
  }

  const move = (m: DiffMove) => {
    const el = scrollRef.current
    if (!el || rows.length === 0) return
    if (m.to === "sideways") return void (el.scrollLeft += m.by * SIDEWAYS)
    const { height, below, from } = inView(el)
    const to = moveFrom(rows, from, m, Math.max(1, Math.floor(height / 2 / LINE_HEIGHT)))
    putCursor(to)

    const y = offsets[to]!
    const end = y + rowHeight(rows[to]!)
    const jump = m.to === "change" || m.to === "line"
    if (y - ROOM_ABOVE < el.scrollTop) el.scrollTop = Math.max(0, y - ROOM_ABOVE)
    else if (end + below > el.scrollTop + height) el.scrollTop = jump ? y - ROOM_ABOVE : end + below - height
    setScrollTop(el.scrollTop)
    // A chunk is a box inside a longer list.
    el.scrollIntoView?.({ block: "nearest" })
  }
  const select = (on = anchor === null) => {
    const el = scrollRef.current
    if (!on) return setAnchor(null)
    if (!el || rows.length === 0) return
    const at = inView(el).from
    putCursor(at)
    setAnchor(at)
  }
  const line = () => {
    const el = scrollRef.current
    if (!el || !comments) return undefined
    const { from } = inView(el)
    // On a heading: the line below it.
    const at = rows.findIndex((r, i) => i >= from && (comments.lines.has(r.rowIndex) || r.newLine !== null))
    if (at < 0) return undefined
    putCursor(at)
    const { rowIndex, newLine, oldLine, content } = rows[at]!
    return comments.lines.get(rowIndex) ?? { row: rowIndex, side: "new", line: newLine!, other: oldLine ?? 0, text: content }
  }
  /** What a comment started on this line is about: all that is selected, when the line is part of that. */
  const add = (at: DiffLine) => {
    if (!comments) return
    const picked = from < to ? rows.slice(from, to + 1).flatMap(lineOf) : []
    comments.onComment(picked.some((l) => l.row === at.row) ? picked : [at])
  }
  const comment = () => {
    if (from < to) {
      const picked = rows.slice(from, to + 1).flatMap(lineOf)
      if (picked.length) return comments?.onComment(picked)
    }
    const at = line()
    if (at) comments?.onComment([at])
  }
  const around = () => {
    const el = scrollRef.current
    if (!el || !rows.length) return
    const { from } = inView(el)
    const gaps = rows.flatMap((r, i) => (r.gap ? [{ gap: r.gap, i }] : []))
    if (!gaps.length) return
    const { gap, i } = gaps.reduce((a, b) => (Math.abs(b.i - from) < Math.abs(a.i - from) ? b : a))
    more(gap, i <= from && gap.up ? "up" : gap.down ? "down" : "up")
  }
  useImperativeHandle(mover, () => ({ move, select, line, comment, more: around }))

  const stepKey = activeStep ? `${activeStep.title}:${JSON.stringify(activeStep.rows)}` : ""
  const activeStepRef = useRef(activeStep)
  activeStepRef.current = activeStep

  const skipStep = useRef(placed.current !== null)
  // Scroll to the first row of the active walkthrough step only when the step value actually changes (§5.1).
  const goToStep = useEffectEvent(() => {
    // Another view of the same file starts where the last one was.
    if (skipStep.current) return void (skipStep.current = false)
    const step = activeStepRef.current
    if (!step || step.rows.length === 0 || rows.length === 0) return
    const firstDisplayIdx = rows.findIndex((r) => isRowInRanges(r.rowIndex, step.rows))
    if (firstDisplayIdx < 0) return
    startRef.current = firstDisplayIdx
    if (cursorRef.current !== null) {
      setAnchor(null)
      putCursor(firstDisplayIdx)
    }

    const targetY = Math.max(0, (offsets[firstDisplayIdx] ?? 0) - LINE_HEIGHT * 2)
    setScrollTop(targetY)
    const el = scrollRef.current
    if (el) {
      el.scrollTop = targetY
      const rowEl = el.querySelector<HTMLElement>(`[data-row-index="${rows[firstDisplayIdx]!.rowIndex}"]`)
      if (rowEl && typeof rowEl.scrollIntoView === "function") {
        rowEl.scrollIntoView({ block: "nearest" })
      }
    }
  })
  // Not when more of the file is shown: that would pull the reader back.
  useEffect(() => goToStep(), [stepKey, base])

  const { startIdx, endIdx } = useMemo(() => {
    if (rows.length === 0) return { startIdx: 0, endIdx: 0 }
    const effectiveHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
    const firstVisible = findOffsetIndex(offsets, scrollTop)
    const lastVisible = findOffsetIndex(offsets, scrollTop + effectiveHeight)
    const start = Math.max(0, firstVisible - OVERSCAN)
    const end = Math.min(rows.length, lastVisible + OVERSCAN + 1)
    return { startIdx: start, endIdx: end }
  }, [rows.length, offsets, scrollTop, viewportHeight])

  const visibleRows = rows.slice(startIdx, endIdx)
  const topOffset = offsets[startIdx] ?? 0
  const at = cursor === null ? undefined : rows[cursor]
  const hiddenUnicode = useMemo(() => {
    let bidi = 0
    let invisible = 0
    for (const row of rows) {
      if (row.kind === "hunk") continue
      const c = countHiddenUnicode(row.content)
      bidi += c.bidi
      invisible += c.invisible
    }
    return { bidi, invisible, total: bidi + invisible }
  }, [rows])

  return (
    <div className={cx("diff-wrap", full && "mf-full", className)}>
      {hiddenUnicode.total > 0 && (
        <div className="mf-unicode-banner" role="alert" data-testid="unicode-warning">
          Hidden Unicode detected: {hiddenUnicode.total} {hiddenUnicode.bidi > 0 ? "bidirectional or invisible" : "invisible"} character
          {hiddenUnicode.total === 1 ? "" : "s"} shown as <code>⟦U+XXXX⟧</code> markers.
        </div>
      )}
      <div
        ref={scrollRef}
        className="diff-scroll mf-diff-viewport"
        role="region"
        aria-label={ariaLabel}
        tabIndex={0}
        onScroll={handleScroll}
        onMouseUp={takeText}
        data-testid="unified-diff-viewport"
      >
        <div className="mf-diff-canvas" style={{ height: `${totalHeight}px` }}>
          <div className="mf-diff-window" style={{ transform: `translateY(${topOffset}px)` }}>
            {visibleRows.map((row, idx) => {
              const highlighted = isRowInRanges(row.rowIndex, activeStep?.rows)
              if (row.kind === "hunk") {
                return (
                  <div
                    key={`${row.rowIndex}-${startIdx + idx}`}
                    className={cx("hunk-head", "mf-diff-hunk", highlighted && "hl", startIdx + idx === cursor && "at")}
                    data-row-index={row.rowIndex}
                    data-highlighted={highlighted ? "true" : undefined}
                  >
                    {row.gap && <GapButtons gap={row.gap} busy={file?.loading ?? false} onMore={more} />}
                    {row.gap && file?.problem && <span role="alert">{file.problem}</span>}
                    <span>{row.hunkRange ?? row.content}</span>
                    {row.hunkSection && <span className="hunk-path">{row.hunkSection}</span>}
                  </div>
                )
              }

              const sign = row.kind === "add" ? "+" : row.kind === "del" ? "\u2212" : " "
              return (
                <div
                  key={`${row.rowIndex}-${startIdx + idx}`}
                  className={cx(
                    "dline",
                    "mf-diff-row",
                    row.kind === "add" && "add",
                    row.kind === "del" && "del",
                    highlighted && "hl",
                    startIdx + idx === cursor && "at",
                    comments?.noted?.has(row.rowIndex) && "noted",
                    from < to && startIdx + idx >= from && startIdx + idx <= to && "picked",
                  )}
                  data-row-index={row.rowIndex}
                  data-highlighted={highlighted ? "true" : undefined}
                  onMouseDown={(e) => dragLines(e, startIdx + idx)}
                  // The line cursor follows the mouse too, but not while text is being selected.
                  onClick={(e) => {
                    if (e.shiftKey && cursor !== null) setAnchor(anchor ?? cursor)
                    else if (window.getSelection()?.isCollapsed === false) return
                    else setAnchor(null)
                    putCursor(startIdx + idx)
                  }}
                >
                  {comments && (
                    <PinCell line={[lineOf(row)].flat()[0]} pin={comments.pins.get(row.rowIndex)} comments={comments} onAdd={add} />
                  )}
                  {!full && (
                    <span className="no" aria-hidden="true">
                      {row.oldLine ?? ""}
                    </span>
                  )}
                  <span className="no" aria-hidden="true">
                    {row.newLine ?? ""}
                  </span>
                  <span className="sign" aria-hidden="true">
                    {sign}
                  </span>
                  <span className="code">
                    {row.content.length > MAX_DISPLAY_LINE && !expandedLines.has(row.rowIndex) ? (
                      <>
                        <HighlightedCode content={row.content.slice(0, MAX_DISPLAY_LINE)} filePath={filePath} />
                        <button
                          type="button"
                          className="mf-line-expand"
                          onClick={(e) => {
                            e.stopPropagation()
                            setExpandedLines((prev) => new Set(prev).add(row.rowIndex))
                          }}
                        >
                          … show {(row.content.length - MAX_DISPLAY_LINE).toLocaleString()} more chars
                        </button>
                      </>
                    ) : (
                      <HighlightedCode content={row.content} filePath={filePath} />
                    )}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
      {/* The cursor is only drawn, so it is said as well. */}
      <div className="mfc-sr" role="status">
        {at &&
          `${at.kind === "add" ? "Added" : at.kind === "del" ? "Removed" : at.kind === "hunk" ? "Section" : "Line"} ${at.newLine ?? at.oldLine ?? ""}: ${at.content}`}
      </div>
    </div>
  )
}
