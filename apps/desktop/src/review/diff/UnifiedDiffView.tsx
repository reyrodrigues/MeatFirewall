import { countHiddenUnicode, splitHiddenUnicode, type BriefStep, type DiffLine } from "@meatfirewall/shared"
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react"
import { cx } from "../../components"
import { moveFrom, type DiffComments, type DiffMove, type DiffMover, type DiffPin } from "./cursor"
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
}

const PinMark = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 15 4.6 11.4A6 6 0 1 1 11.4 11.4Z" fill="currentColor" />
  </svg>
)

/** Before the line numbers: the pin of a comment, or the button that starts one. */
function PinCell({ line, pin, comments }: { line: DiffLine | undefined; pin: DiffPin | undefined; comments: DiffComments }) {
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
          title="Comment on this line (A)"
          onClick={(e) => {
            e.stopPropagation()
            comments.onComment(line)
          }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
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
  if (tokens.length === 0) return <>{" "}</>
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
  rows,
  filePath,
  activeStep,
  className,
  "aria-label": ariaLabel = "Unified diff",
  mover,
  comments,
  selection,
}: UnifiedDiffViewProps) {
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
  const tellsSelection = useRef(false)
  useEffect(() => {
    // The views of other chunks have nothing to say about a selection that is not theirs.
    if (!selection || !lines || (from < 0 && !tellsSelection.current)) return
    tellsSelection.current = from >= 0
    selection.set(from < 0 ? [] : rows.slice(from, to + 1).flatMap((r) => lines.get(r.rowIndex) ?? []))
  }, [selection, lines, rows, from, to])
  useEffect(() => () => void (tellsSelection.current && selection?.set([])), [selection])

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
  useEffect(() => {
    startRef.current = 0
    setAnchor(null)
    setExpandedLines(new Set())
    putCursor(null)
  }, [rows])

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
    const at = rows.findIndex((r, i) => i >= from && comments.lines.has(r.rowIndex))
    if (at < 0) return undefined
    putCursor(at)
    return comments.lines.get(rows[at]!.rowIndex)
  }
  const comment = () => {
    const at = line()
    if (at) comments?.onComment(at)
  }
  useImperativeHandle(mover, () => ({ move, select, line, comment }))

  const stepKey = activeStep ? `${activeStep.title}:${JSON.stringify(activeStep.rows)}` : ""
  const activeStepRef = useRef(activeStep)
  activeStepRef.current = activeStep

  // Scroll to the first row of the active walkthrough step only when the step value actually changes (§5.1).
  useEffect(() => {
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
  }, [stepKey, rows, offsets])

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
    <div className={cx("diff-wrap", className)}>
      {hiddenUnicode.total > 0 && (
        <div className="mf-unicode-banner" role="alert" data-testid="unicode-warning">
          Hidden Unicode detected: {hiddenUnicode.total} {hiddenUnicode.bidi > 0 ? "bidirectional or invisible" : "invisible"} character{hiddenUnicode.total === 1 ? "" : "s"} shown as <code>⟦U+XXXX⟧</code> markers.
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
                    from < to && startIdx + idx >= from && startIdx + idx <= to && "picked",
                  )}
                  data-row-index={row.rowIndex}
                  data-highlighted={highlighted ? "true" : undefined}
                  // Shift would select text from wherever the last click was.
                  onMouseDown={(e) => e.shiftKey && cursor !== null && e.preventDefault()}
                  // The line cursor follows the mouse too, but not while text is being selected.
                  onClick={(e) => {
                    if (e.shiftKey && cursor !== null) setAnchor(anchor ?? cursor)
                    else if (window.getSelection()?.isCollapsed === false) return
                    else setAnchor(null)
                    putCursor(startIdx + idx)
                  }}
                >
                  {comments && <PinCell line={comments.lines.get(row.rowIndex)} pin={comments.pins.get(row.rowIndex)} comments={comments} />}
                  <span className="no" aria-hidden="true">
                    {row.oldLine ?? ""}
                  </span>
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
        {at && `${at.kind === "add" ? "Added" : at.kind === "del" ? "Removed" : at.kind === "hunk" ? "Section" : "Line"} ${at.newLine ?? at.oldLine ?? ""}: ${at.content}`}
      </div>
    </div>
  )
}
