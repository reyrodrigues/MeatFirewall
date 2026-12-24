import type { BriefStep, ChunkProgress, DiffChunk } from "@meatfirewall/shared"
import { useCallback, useEffect, useMemo, useRef, useState, useImperativeHandle, type KeyboardEvent, type MutableRefObject, type Ref } from "react"
import { Button, cx, DiffStats } from "../../components"
import type { DiffComments, DiffMover } from "./cursor"
import type { FileText } from "./fileText"
import type { LineSelection } from "./selection"
import { extractChunkRows, type ParsedDiff } from "./parseDiff"
import { UnifiedDiffView } from "./UnifiedDiffView"

export interface ChunkedDiffViewProps {
  parsed: ParsedDiff
  filePath: string
  chunks: DiffChunk[]
  chunkTitles?: string[]
  progress: ChunkProgress | null
  activeChunkIndex: number
  activeStep?: BriefStep | null
  onSelectChunk: (chunkIndex: number) => void
  onMarkChunkReviewed: (chunkIndex: number, nextChunkIndex?: number) => void
  /** Does what the button of the current chunk does. */
  markChunk?: Ref<() => void>
  mover?: Ref<DiffMover>
  comments?: DiffComments
  /** Told which lines are selected. */
  selection?: LineSelection
  file?: FileText
  place?: MutableRefObject<number | null>
}

function getChunkTitle(chunk: DiffChunk, chunkTitles?: string[]): string {
  const named = chunkTitles?.[chunk.index]
  if (named && named.trim()) return named
  const match = chunk.header.match(/^@@[^@]+@@\s*(.*)$/)
  const rest = match?.[1]?.trim()
  return rest || chunk.header
}

export function ChunkedDiffView({
  parsed,
  filePath,
  chunks,
  chunkTitles,
  progress,
  activeChunkIndex,
  activeStep,
  onSelectChunk,
  onMarkChunkReviewed,
  markChunk,
  mover,
  comments,
  selection,
  file,
  place,
}: ChunkedDiffViewProps) {
  const reviewedSet = useMemo(() => new Set(progress?.reviewed ?? []), [progress?.reviewed])
  // Tracks chunks explicitly expanded by the user (e.g. reopening a reviewed chunk).
  const [expandedChunks, setExpandedChunks] = useState<Set<number>>(() => new Set([activeChunkIndex]))
  const headerRefs = useRef<Map<number, HTMLButtonElement>>(new Map())

  // Keep the active chunk expanded; collapse reviewed chunks automatically when focus moves away (§5.3).
  useEffect(() => {
    setExpandedChunks((prev) => (prev.size === 1 && prev.has(activeChunkIndex) ? prev : new Set([activeChunkIndex])))
  }, [activeChunkIndex, reviewedSet])

  const reviewedCount = reviewedSet.size
  const totalCount = chunks.length
  const pct = totalCount > 0 ? Math.round((reviewedCount / totalCount) * 100) : 0

  const handleHeaderClick = useCallback(
    (index: number) => {
      if (index === activeChunkIndex) {
        setExpandedChunks((prev) => {
          const next = new Set(prev)
          if (next.has(index)) next.delete(index)
          else next.add(index)
          return next
        })
      } else {
        onSelectChunk(index)
        setExpandedChunks(new Set([index]))
      }
    },
    [activeChunkIndex, onSelectChunk],
  )

  const handleMarkReviewed = useCallback(
    (index: number) => {
      const nextUnreviewed = chunks.find((c) => c.index > index && !reviewedSet.has(c.index))
      const fallbackNext = index + 1 < chunks.length ? index + 1 : undefined
      const targetNext = nextUnreviewed?.index ?? fallbackNext
      // From a chunk's title, the next press is about the next chunk.
      if (targetNext !== undefined && document.activeElement === headerRefs.current.get(index)) headerRefs.current.get(targetNext)?.focus()
      onMarkChunkReviewed(index, targetNext)
      setExpandedChunks(targetNext !== undefined ? new Set([targetNext]) : new Set())
    },
    [chunks, onMarkChunkReviewed, reviewedSet],
  )
  useImperativeHandle(markChunk, () => () => handleMarkReviewed(activeChunkIndex), [handleMarkReviewed, activeChunkIndex])

  const handleHeaderKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
      let targetIdx: number | null = null
      if (e.key === "ArrowDown" || e.key === "j") {
        targetIdx = Math.min(chunks.length - 1, index + 1)
      } else if (e.key === "ArrowUp" || e.key === "k") {
        targetIdx = Math.max(0, index - 1)
      } else if (e.key === "Home") {
        targetIdx = 0
      } else if (e.key === "End") {
        targetIdx = chunks.length - 1
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault()
        handleMarkReviewed(index)
        return
      }

      if (targetIdx !== null && targetIdx !== index) {
        e.preventDefault()
        headerRefs.current.get(targetIdx)?.focus()
      }
    },
    [chunks.length, handleMarkReviewed],
  )

  return (
    <div className="chunk-stack" data-testid="chunked-diff-view">
      <div className="mf-chunk-toolbar">
        <div className="mf-chunk-progress">
          <span>
            <b>{reviewedCount}</b> of <b>{totalCount}</b> chunks reviewed
          </span>
          <div className="mf-chunk-progress__bar" aria-hidden="true">
            <div className="mf-chunk-progress__fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
        <span>↑ ↓ moves between chunks, r marks one reviewed</span>
      </div>

      {chunks.map((chunk) => {
        const isCurrent = chunk.index === activeChunkIndex
        const isReviewed = reviewedSet.has(chunk.index)
        const isExpanded = expandedChunks.has(chunk.index)
        const isUpcoming = !isCurrent && !isReviewed && chunk.index > activeChunkIndex
        const title = getChunkTitle(chunk, chunkTitles)

        return (
          <div
            key={chunk.index}
            className={cx(
              "chunk-card",
              isCurrent && "current",
              isExpanded && "is-expanded",
              isUpcoming && "is-upcoming",
            )}
            data-testid={`chunk-card-${chunk.index}`}
            data-chunk-index={chunk.index}
            data-reviewed={isReviewed ? "true" : "false"}
            data-expanded={isExpanded ? "true" : "false"}
          >
            <button
              ref={(node) => {
                if (node) headerRefs.current.set(chunk.index, node)
                else headerRefs.current.delete(chunk.index)
              }}
              type="button"
              className="chunk-head mf-chunk-head-btn"
              aria-expanded={isExpanded}
              onClick={() => handleHeaderClick(chunk.index)}
              onKeyDown={(e) => handleHeaderKeyDown(e, chunk.index)}
            >
              <svg
                className="chev"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <path d="m9 6 6 6-6 6" />
              </svg>
              <span className="idx">Chunk {chunk.index + 1}</span>
              <span className="mf-chunk-title" title={title}>
                {title}
              </span>
              <span className="spacer" />
              <DiffStats additions={chunk.additions} deletions={chunk.deletions} size="sm" />
              {isReviewed ? (
                <span className="done">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
                    <path d="m5 13 4 4L19 7" />
                  </svg>
                  Reviewed
                </span>
              ) : null}
            </button>

            {isExpanded && (
              <div className="chunk-body" data-testid={`chunk-body-${chunk.index}`}>
                <ChunkBody
                  parsed={parsed}
                  filePath={filePath}
                  chunk={chunk}
                  isReviewed={isReviewed}
                  hasNext={chunk.index + 1 < chunks.length}
                  activeStep={isCurrent ? activeStep : null}
                  onMarkReviewed={() => handleMarkReviewed(chunk.index)}
                  mover={isCurrent ? mover : undefined}
                  comments={comments}
                  selection={selection}
                  file={file}
                  place={isCurrent ? place : undefined}
                />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

interface ChunkBodyProps {
  parsed: ParsedDiff
  filePath: string
  chunk: DiffChunk
  isReviewed: boolean
  hasNext: boolean
  activeStep?: BriefStep | null
  onMarkReviewed: () => void
  mover?: Ref<DiffMover>
  comments?: DiffComments
  /** Told which lines are selected. */
  selection?: LineSelection
  file?: FileText
  place?: MutableRefObject<number | null>
}

function ChunkBody({
  parsed,
  filePath,
  chunk,
  isReviewed,
  hasNext,
  activeStep,
  onMarkReviewed,
  mover,
  comments,
  selection,
  file,
  place,
}: ChunkBodyProps) {
  const { rows, hasPairedReplacement } = useMemo(() => extractChunkRows(parsed, chunk), [parsed, chunk])

  return (
    <div className="mf-chunk-body-inner">
      {hasPairedReplacement && (
        <div className="mf-chunk-paired-bar" data-testid={`chunk-paired-${chunk.index}`}>
          <span>Removed lines are shown beside the lines that replace them</span>
        </div>
      )}
      <div className="mf-chunk-diff-host">
        <UnifiedDiffView
          rows={rows}
          filePath={filePath}
          activeStep={activeStep}
          aria-label={`Chunk ${chunk.index + 1} diff`}
          mover={mover}
          comments={comments}
          selection={selection}
          file={file}
          place={place}
        />
      </div>
      {!isReviewed && (
        <div className="mf-chunk-actions">
          <Button variant="primary" size="sm" onClick={onMarkReviewed}>
            {hasNext ? "Mark reviewed, go to next" : "Mark reviewed"}
          </Button>
        </div>
      )}
    </div>
  )
}
