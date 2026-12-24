import {
  codeHostOf,
  isLargeFile,
  outsideLine,
  pageOf,
  type Brief,
  type BriefStep,
  type ChunkProgress,
  type DiffChunk,
  type FileRow,
} from "@meatfirewall/shared"
import { memo, useCallback, useEffect, useEffectEvent, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react"
import { useCore, useEvent, useQuery } from "../../bridge"
import { cx, EmptyState, ErrorBanner, isSafeHttpsUrl } from "../../components"
import { ChunkedDiffView } from "./ChunkedDiffView"
import type { DiffComments, DiffMover } from "./cursor"
import { fullRows } from "./context"
import { useFileText } from "./fileText"
import type { LineSelection } from "./selection"
import { FileHeader, type AskWhyContext } from "./FileHeader"
import { MovedFileView } from "./MovedFileView"
import { isRowInRanges, parseDiff } from "./parseDiff"
import { UnifiedDiffView } from "./UnifiedDiffView"
import "./diff.css"

export interface LoadedDiff {
  prId: string
  path: string
  diffHash: string
  chunks: DiffChunk[]
  /** The file's diff text. */
  diff: string | null
}

export interface DiffPaneProps {
  prId: string | null
  file: FileRow | null
  /** Optional file brief (used for large-file chunk titles). */
  brief?: Brief | null
  /** Active walkthrough step from the Brief pane (§5.1). */
  activeStep?: BriefStep | null
  /** Optional controlled chunk index for large files. */
  activeChunkIndex?: number
  /** Called whenever `files.diff` resolves for the displayed file (for verdicts and autopilot). */
  onDiffLoaded?: (diff: LoadedDiff) => void
  /** Called when `files.diff` fails for the displayed file so the parent clears its shown diff. */
  onDiffError?: (info: { prId: string; path: string }) => void
  /**
   * Called when a person moves to a chunk here. Without `activeChunkIndex` also with the starting
   * chunk of a large file, and when its progress changes.
   */
  onChunkChange?: (chunkIndex: number, progress: ChunkProgress | null, path: string) => void
  /** Called when the user clicks "Ask why" in the Touched-by header (§6 #8). */
  onAskWhy?: (ctx: AskWhyContext) => void
  /** Shows only the files that this session touched. */
  onShowSessionFiles?: (sessionId: string, label: string) => void
  /** Optional PR URL (e.g. https://github.com/owner/repo/pull/1) for linking to GitHub when no diff is returned. */
  prUrl?: string
  /** Optional head commit SHA to build a address of the file for binary/oversized files. */
  headSha?: string
  /** Optional handler for opening external https URLs (defaults to standard anchor with rel="noopener noreferrer"). */
  onOpenExternalUrl?: (url: string) => void
  className?: string
  /** Moves the line cursor. Null while no lines are on screen. */
  mover?: Ref<DiffMover>
  /** Marks the chunk on screen reviewed and goes to the next. Null for a file without chunks. */
  markChunk?: Ref<() => void>
  /** Pins on lines, and starting one. */
  comments?: DiffComments
  /** Told which lines are selected. */
  selection?: LineSelection
  /** Goes from the diff to the whole file and back. */
  fullFile?: Ref<() => void>
}

export const DiffPane = memo(function DiffPane({
  prId,
  file,
  brief,
  activeStep,
  activeChunkIndex: controlledChunkIndex,
  onDiffLoaded,
  onDiffError,
  onChunkChange,
  onAskWhy,
  onShowSessionFiles,
  prUrl,
  headSha,
  onOpenExternalUrl,
  className,
  mover,
  markChunk,
  comments,
  selection,
  fullFile,
}: DiffPaneProps) {
  const client = useCore()
  const filePath = file?.path ?? ""
  const pureRename = Boolean(file?.pureRename)
  const shouldFetch = Boolean(prId && file && !pureRename)

  const diffQuery = useQuery("files.diff", { prId: prId ?? "", path: filePath }, { enabled: shouldFetch })
  const { refetch: refetchDiff } = diffQuery
  const sessionsQuery = useQuery("files.sessions", { prId: prId ?? "", path: filePath }, { enabled: Boolean(prId && file) })

  // Session discovery finishes after the PR first appears. Diff refetches are gated on file.diffHash / headSha below.
  useEvent("pr.updated", (payload) => {
    if (!prId || !file || payload.prId !== prId) return
    void sessionsQuery.refetch()
  })

  // Refetch files.diff only when the file's diffHash or PR headSha actually changes.
  const fileKey = prId && file ? `${prId}\u0000${file.path}` : ""
  const prevVersionRef = useRef<{ key: string; diffHash?: string; headSha?: string }>({
    key: fileKey,
    diffHash: file?.diffHash,
    headSha,
  })
  useEffect(() => {
    const prev = prevVersionRef.current
    prevVersionRef.current = { key: fileKey, diffHash: file?.diffHash, headSha }
    if (!shouldFetch || prev.key !== fileKey) return
    if (prev.diffHash !== file?.diffHash || prev.headSha !== headSha) {
      void refetchDiff()
    }
  }, [shouldFetch, fileKey, file?.diffHash, headSha, refetchDiff])

  const diffData = diffQuery.data
  const sessions = sessionsQuery.data?.sessions ?? []

  // Surface loaded diff (hash + chunks) or failure directly to the parent.
  const onDiffLoadedRef = useRef(onDiffLoaded)
  onDiffLoadedRef.current = onDiffLoaded
  const onDiffErrorRef = useRef(onDiffError)
  onDiffErrorRef.current = onDiffError
  const lastReportedRef = useRef<{ key: string; data: object } | null>(null)
  useEffect(() => {
    if (!shouldFetch || !prId) {
      lastReportedRef.current = null
      return
    }
    if (diffQuery.error) {
      lastReportedRef.current = null
      onDiffErrorRef.current?.({ prId, path: filePath })
      return
    }
    if (diffData && !diffQuery.loading && (lastReportedRef.current?.key !== fileKey || lastReportedRef.current?.data !== diffData)) {
      lastReportedRef.current = { key: fileKey, data: diffData }
      onDiffLoadedRef.current?.({
        prId,
        path: filePath,
        diffHash: diffData.diffHash,
        chunks: diffData.chunks,
        diff: diffData.diff,
      })
    }
  }, [shouldFetch, prId, filePath, fileKey, diffData, diffQuery.loading, diffQuery.error])

  const parsed = useMemo(() => (diffData?.diff ? parseDiff(diffData.diff) : null), [diffData?.diff])

  const binaryDiff = /^(Binary files .* differ|GIT binary patch)$/m.test(diffData?.diff ?? "")

  const isLargeChunked = Boolean(file && diffData && diffData.chunks.length > 0 && (diffData.large || file.large || isLargeFile(file)))

  // What was chosen here, for one version of one file. It stands until the core sends
  // newer progress or a newer diff about the file.
  const stateKey = `${prId}\u0000${filePath}\u0000${diffData?.diffHash ?? ""}`
  const externalProgress = file?.progress ?? diffData?.progress ?? null
  const [local, setLocal] = useState<{
    key: string
    index: number
    progress: ChunkProgress | null
    /** The data/progress it was chosen over; ignored while files.focus is still out. */
    data: typeof diffData
    fileProgress: ChunkProgress | null | undefined
    pending: boolean
    seq: number
  } | null>(null)
  const seqRef = useRef(0)
  const dataRef = useRef(diffData)
  dataRef.current = diffData
  const fileProgressRef = useRef(file?.progress)
  fileProgressRef.current = file?.progress

  const held =
    local && local.key === stateKey && (local.pending || (local.data === diffData && local.fileProgress === file?.progress)) ? local : null
  const effectiveProgress = held ? held.progress : externalProgress
  const activeChunk = controlledChunkIndex ?? held?.index ?? effectiveProgress?.current ?? 0
  const chunkTotal = diffData?.chunks.length ?? 0
  const chunkShown = Boolean(prId && filePath && isLargeChunked && activeChunk >= 0 && activeChunk < chunkTotal)

  const onChunkChangeRef = useRef(onChunkChange)
  onChunkChangeRef.current = onChunkChange

  // Tells the parent which chunk is on screen. Only ever about the file that is shown.
  const reportedRef = useRef("")
  const report = useCallback(
    (index: number, progress: ChunkProgress | null) => {
      const signature = `${stateKey}|${index}|${JSON.stringify(progress)}`
      if (reportedRef.current === signature) return
      reportedRef.current = signature
      onChunkChangeRef.current?.(index, progress, filePath)
    },
    [stateKey, filePath],
  )
  useEffect(() => {
    // A parent that sets the chunk knows it already. Repeating it could undo a newer move of its own.
    if (controlledChunkIndex !== undefined) return
    if (chunkShown) report(activeChunk, effectiveProgress)
    else reportedRef.current = ""
  })

  const focusChunk = useCallback(
    (index: number, markReviewed?: number) => {
      if (!prId || !file) return
      const seq = ++seqRef.current
      setLocal({
        key: stateKey,
        index,
        progress: effectiveProgress,
        data: dataRef.current,
        fileProgress: fileProgressRef.current,
        pending: true,
        seq,
      })
      report(index, effectiveProgress)
      const settle = (progress?: ChunkProgress | null) =>
        setLocal((now) =>
          now?.seq === seq
            ? {
                ...now,
                progress: progress === undefined ? now.progress : progress,
                data: dataRef.current,
                fileProgress: fileProgressRef.current,
                pending: false,
              }
            : now,
        )
      void client
        .call("files.focus", {
          prId,
          path: file.path,
          chunkIndex: index,
          ...(markReviewed === undefined ? {} : { markReviewed }),
        })
        .then((res) => settle(res.progress))
        .catch(() => settle())
    },
    [prId, file, client, stateKey, effectiveProgress, report],
  )

  const handleSelectChunk = useCallback((chunkIndex: number) => focusChunk(chunkIndex), [focusChunk])
  const handleMarkChunkReviewed = useCallback(
    (chunkIndex: number, nextChunkIndex?: number) => focusChunk(nextChunkIndex ?? chunkIndex, chunkIndex),
    [focusChunk],
  )

  // ------------------------------------------------------------ the rest of the file

  // The diff of a new or removed file is all there is of it.
  const partial = file && file.status !== "added" && file.status !== "removed" && parsed && parsed.displayRows.length > 0
  const fileText = useFileText({ prId, path: filePath, headSha, diff: partial ? (diffData?.diff ?? null) : null })
  const place = useRef<number | null>(null)
  const placeOf = useRef(fileKey)
  // Before the views of the new file are drawn: they write it.
  if (placeOf.current !== fileKey) {
    placeOf.current = fileKey
    place.current = null
  }
  const [fullOf, setFullOf] = useState<string | null>(null)
  const wantsFull = fullOf === fileKey && Boolean(fileText)
  useEffect(() => setFullOf(null), [fileKey])
  const loadText = fileText?.load
  // Also after a refresh that brought another diff.
  useEffect(() => {
    if (wantsFull) loadText?.()
  }, [wantsFull, loadText])
  const setFull = useCallback((on: boolean) => setFullOf(on ? fileKey : null), [fileKey])
  useImperativeHandle(fullFile, () => () => void (fileText && setFull(!wantsFull)), [fileText, setFull, wantsFull])
  const whole = useMemo(
    () => (wantsFull && fileText?.lines && parsed ? fullRows(fileText.diff, (row) => parsed.kind[row] === "add", fileText.lines) : null),
    [wantsFull, fileText, parsed],
  )
  // A step or comment about removed lines only: those are in the diff.
  const stepRows = activeStep?.rows
  const follow = useEffectEvent((stepRows: BriefStep["rows"] | undefined) => {
    const outside = stepRows?.length ? outsideLine(stepRows[0]![0]) : undefined
    if (outside !== undefined && !whole && fileText) {
      // A comment on a line that the diff leaves out: the whole file has it.
      place.current = Math.max(1, outside - 3)
      setFull(true)
    } else if (whole && stepRows?.length && !whole.some((r) => isRowInRanges(r.rowIndex, stepRows))) setFull(false)
  })
  // Only when it leads somewhere new: the whole file can be opened while such a step is on.
  useEffect(() => follow(stepRows), [stepRows])

  if (!prId || !file) {
    return (
      <main className={cx("review-middle", "mf-diff-pane", className)} data-testid="diff-pane">
        <div className="mf-diff-state">
          <EmptyState
            icon={
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                <path d="M14 2v6h6M8 13h8M8 17h5" />
              </svg>
            }
            title="No file selected"
            description="Choose a file on the left to see its diff."
          />
        </div>
      </main>
    )
  }

  return (
    <main className={cx("review-middle", "mf-diff-pane", className)} data-testid="diff-pane">
      <FileHeader
        file={file}
        sessions={sessions}
        large={isLargeChunked}
        chunkCount={diffData?.chunks.length ?? 0}
        activeChunkIndex={activeChunk}
        onAskWhy={onAskWhy}
        onShowSessionFiles={onShowSessionFiles}
        full={fileText ? wantsFull : undefined}
        onFull={setFull}
      />

      <div className="mf-diff-pane__body">
        {pureRename ? (
          <MovedFileView oldPath={file.previousPath ?? file.path} newPath={file.path} />
        ) : diffQuery.error ? (
          <div className="mf-diff-state" data-testid="diff-error-state">
            <ErrorBanner
              className="mf-diff-state__error"
              title="Could not load diff"
              message={diffQuery.error.message}
              code={diffQuery.error.code}
              onRetry={() => void diffQuery.refetch()}
            />
          </div>
        ) : diffQuery.loading && !diffData ? (
          <div className="mf-diff-state" data-testid="diff-loading-state">
            <div className="mf-diff-loading" role="status">
              Loading diff…
            </div>
          </div>
        ) : !diffData || diffData.diff === null || (binaryDiff && !parsed?.displayRows.length) ? (
          (() => {
            // Only the row or the diff can say a file is binary; a missing diff does not.
            const isBinary = binaryDiff || Boolean(file.lowTouchReason?.startsWith("Binary"))
            const page =
              prUrl && isSafeHttpsUrl(prUrl) ? pageOf({ prUrl, headSha, path: file.path, removed: file.status === "removed" }) : null
            return (
              <div className="mf-diff-state" data-testid="diff-binary-state">
                <EmptyState
                  icon={
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <circle cx="8.5" cy="8.5" r="1.5" />
                      <path d="m21 15-5-5L5 21" />
                    </svg>
                  }
                  title={isBinary ? "Binary file" : `${prUrl ? codeHostOf(prUrl).name : "The host"} gave no diff for this file`}
                  description={
                    isBinary ? "There is no diff to show for it. Open it there, then decide here." : "Open it there, then decide here."
                  }
                  actions={
                    page ? (
                      <a
                        className="mf-btn mf-btn--outline mf-btn--sm"
                        href={page}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={
                          onOpenExternalUrl
                            ? (e) => {
                                e.preventDefault()
                                onOpenExternalUrl(page)
                              }
                            : undefined
                        }
                      >
                        View file on {codeHostOf(prUrl!).name}
                      </a>
                    ) : undefined
                  }
                />
              </div>
            )
          })()
        ) : !parsed || parsed.displayRows.length === 0 ? (
          <div className="mf-diff-state" data-testid="diff-empty-state">
            <EmptyState title="No text changes" description="All sizzle, no diff. The diff of this file has no changed lines." />
          </div>
        ) : wantsFull && !whole ? (
          <div className="mf-diff-state">
            {fileText!.problem ? (
              <ErrorBanner
                className="mf-diff-state__error"
                title="Could not show the whole file"
                message={fileText!.problem}
                onRetry={fileText!.load}
              />
            ) : (
              <div className="mf-diff-loading" role="status">
                Loading the file…
              </div>
            )}
          </div>
        ) : whole ? (
          <UnifiedDiffView
            key={`${fileKey}\u0000full`}
            rows={whole}
            full
            filePath={file.path}
            activeStep={activeStep}
            aria-label={`Whole file ${file.path}`}
            mover={mover}
            comments={comments}
            selection={selection}
            place={place}
          />
        ) : isLargeChunked ? (
          <ChunkedDiffView
            key={fileKey}
            parsed={parsed}
            filePath={file.path}
            chunks={diffData.chunks}
            chunkTitles={brief?.chunkTitles}
            progress={effectiveProgress}
            activeChunkIndex={activeChunk}
            activeStep={activeStep}
            onSelectChunk={handleSelectChunk}
            onMarkChunkReviewed={handleMarkChunkReviewed}
            mover={mover}
            markChunk={markChunk}
            comments={comments}
            selection={selection}
            file={fileText}
            place={place}
          />
        ) : (
          <UnifiedDiffView
            rows={parsed.displayRows}
            filePath={file.path}
            activeStep={activeStep}
            aria-label={`Diff for ${file.path}`}
            mover={mover}
            comments={comments}
            selection={selection}
            file={fileText}
            place={place}
          />
        )}
      </div>
    </main>
  )
})
