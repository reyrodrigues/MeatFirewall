import type { BriefStep } from "@meatfirewall/shared"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { cx } from "../../components"
import { isRowInRanges, tokenizeCode, type DiffDisplayRow } from "./parseDiff"

const LINE_HEIGHT = 20
const HUNK_HEIGHT = 28
const OVERSCAN = 18
const DEFAULT_VIEWPORT_HEIGHT = 600

export interface UnifiedDiffViewProps {
  rows: DiffDisplayRow[]
  filePath?: string
  activeStep?: BriefStep | null
  className?: string
  "aria-label"?: string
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

const HighlightedCode = memo(function HighlightedCode({ content, filePath }: { content: string; filePath?: string }) {
  const tokens = useMemo(() => tokenizeCode(content, filePath), [content, filePath])
  if (tokens.length === 0) return <>{" "}</>
  return (
    <>
      {tokens.map((tok, i) =>
        tok.kind === "plain" ? (
          <span key={i}>{tok.text}</span>
        ) : (
          <span key={i} className={`tok-${tok.kind}`}>
            {tok.text}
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

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (el) setScrollTop(el.scrollTop)
  }, [])

  const stepKey = activeStep ? `${activeStep.title}:${JSON.stringify(activeStep.rows)}` : ""
  const activeStepRef = useRef(activeStep)
  activeStepRef.current = activeStep

  // Scroll to the first row of the active walkthrough step only when the step value actually changes (§5.1).
  useEffect(() => {
    const step = activeStepRef.current
    if (!step || step.rows.length === 0 || rows.length === 0) return
    const firstDisplayIdx = rows.findIndex((r) => isRowInRanges(r.rowIndex, step.rows))
    if (firstDisplayIdx < 0) return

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

  return (
    <div className={cx("diff-wrap", className)}>
      <div
        ref={scrollRef}
        className="diff-scroll mf-diff-viewport"
        role="region"
        aria-label={ariaLabel}
        tabIndex={0}
        onScroll={handleScroll}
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
                    className={cx("hunk-head", "mf-diff-hunk", highlighted && "hl")}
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
                  )}
                  data-row-index={row.rowIndex}
                  data-highlighted={highlighted ? "true" : undefined}
                >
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
                    <HighlightedCode content={row.content} filePath={filePath} />
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
