import {
  isLargeFile,
  type Brief,
  type BriefStep,
  type ChunkProgress,
  type DiffChunk,
  type FileRow,
} from "@meatfirewall/shared"
import { memo, useCallback, useEffect, useMemo, useRef, useState, type Ref } from "react"
import { useCore, useEvent, useQuery } from "../../bridge"
import { cx, EmptyState, ErrorBanner, isSafeHttpsUrl } from "../../components"
import { ChunkedDiffView } from "./ChunkedDiffView"
import type { DiffComments, DiffMover } from "./cursor"
import { FileHeader, type AskWhyContext } from "./FileHeader"
import { MovedFileView } from "./MovedFileView"
import { parseDiff } from "./parseDiff"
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
  /** Optional PR URL (e.g. https://github.com/owner/repo/pull/1) for linking to GitHub when no diff is returned. */
  prUrl?: string
  /** Optional head commit SHA to build a direct blob URL on GitHub for binary/oversized files. */
  headSha?: string
  /** Optional handler for opening external https URLs (defaults to standard anchor with rel="noopener noreferrer"). */
  onOpenExternalUrl?: (url: string) => void
  className?: string
  /** Moves the line cursor. Null while no lines are on screen. */
  mover?: Ref<DiffMover>
  /** Pins on lines, and starting one. */
  comments?: DiffComments
}

function buildGithubFileUrl(prUrl: string | undefined, filePath: string, headSha?: string): string | null {
  if (!prUrl || !isSafeHttpsUrl(prUrl)) return null
  const clean = prUrl.replace(/\/+$/, "")
  const repoMatch = clean.match(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pull\/\d+$/)
  if (repoMatch && headSha && /^[0-9a-f]{7,40}$/i.test(headSha)) {
    const encodedPath = filePath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/")
    const candidate = `${repoMatch[1]}/blob/${headSha}/${encodedPath}`
    return isSafeHttpsUrl(candidate) ? candidate : null
  }
  const fallback = `${clean}/files`
  return isSafeHttpsUrl(fallback) ? fallback : null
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
  prUrl,
  headSha,
  onOpenExternalUrl,
  className,
  mover,
  comments,
}: DiffPaneProps) {
  const client = useCore()
  const filePath = file?.path ?? ""
  const pureRename = Boolean(file?.pureRename)
  const shouldFetch = Boolean(prId && file && !pureRename)

  const diffQuery = useQuery(
    "files.diff",
    { prId: prId ?? "", path: filePath },
    { enabled: shouldFetch },
  )
  const sessionsQuery = useQuery(
    "files.sessions",
    { prId: prId ?? "", path: filePath },
    { enabled: Boolean(prId && file) },
  )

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
      void diffQuery.refetch()
    }
  }, [shouldFetch, fileKey, file?.diffHash, headSha, diffQuery.refetch])

  const diffData = diffQuery.data
  const sessions = sessionsQuery.data?.sessions ?? []

  // Surface loaded diff (hash + chunks) or failure directly to the parent.
  const onDiffLoadedRef = useRef(onDiffLoaded)
  onDiffLoadedRef.current = onDiffLoaded
  const onDiffErrorRef = useRef(onDiffError)
  onDiffErrorRef.current = onDiffError
  const lastReportedRef = useRef<{ key: string; data: object } | null>(null)
  useEffect(() => {
    if (!shouldFetch || !prId || !file) {
      lastReportedRef.current = null
      return
    }
    if (diffQuery.error) {
      lastReportedRef.current = null
      onDiffErrorRef.current?.({ prId, path: file.path })
      return
    }
    if (
      diffData &&
      !diffQuery.loading &&
      (lastReportedRef.current?.key !== fileKey || lastReportedRef.current?.data !== diffData)
    ) {
      lastReportedRef.current = { key: fileKey, data: diffData }
      onDiffLoadedRef.current?.({
        prId,
        path: file.path,
        diffHash: diffData.diffHash,
        chunks: diffData.chunks,
        diff: diffData.diff,
      })
    }
  }, [shouldFetch, prId, file?.path, fileKey, diffData, diffQuery.loading, diffQuery.error])

  const parsed = useMemo(() => (diffData?.diff ? parseDiff(diffData.diff) : null), [diffData?.diff])

  const binaryDiff = /^(Binary files .* differ|GIT binary patch)$/m.test(diffData?.diff ?? "")

  const isLargeChunked = Boolean(
    file &&
      diffData &&
      diffData.chunks.length > 0 &&
      (diffData.large || file.large || isLargeFile(file)),
  )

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
    local &&
    local.key === stateKey &&
    (local.pending || (local.data === diffData && local.fileProgress === file?.progress))
      ? local
      : null
  const effectiveProgress = held ? held.progress : externalProgress
  const activeChunk = controlledChunkIndex ?? held?.index ?? effectiveProgress?.current ?? 0
  const chunkTotal = diffData?.chunks.length ?? 0
  const chunkShown = Boolean(prId && filePath && isLargeChunked && activeChunk >= 0 && activeChunk < chunkTotal)

  const onChunkChangeRef = useRef(onChunkChange)
  onChunkChangeRef.current = onChunkChange

  // Tells the parent which chunk is on screen. Only ever about the file that is shown.
  const reportedRef = useRef("")
  const report = (index: number, progress: ChunkProgress | null) => {
    const signature = `${stateKey}|${index}|${JSON.stringify(progress)}`
    if (reportedRef.current === signature) return
    reportedRef.current = signature
    onChunkChangeRef.current?.(index, progress, filePath)
  }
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
    [prId, file, client, stateKey, effectiveProgress],
  )

  const handleSelectChunk = useCallback((chunkIndex: number) => focusChunk(chunkIndex), [focusChunk])
  const handleMarkChunkReviewed = useCallback(
    (chunkIndex: number, nextChunkIndex?: number) => focusChunk(nextChunkIndex ?? chunkIndex, chunkIndex),
    [focusChunk],
  )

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
            description="Choose a file from the left pane to inspect its diff and authoring sessions."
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
            const githubUrl = buildGithubFileUrl(prUrl, file.path, headSha)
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
                  title={isBinary ? "Binary file — no diff available" : "GitHub gave no diff for this file"}
                  description={
                    isBinary
                      ? "GitHub does not return a text diff for binary files. You can inspect the file on GitHub and still record a verdict."
                      : "You can view it on GitHub and still record a verdict."
                  }
                  actions={
                    githubUrl ? (
                      <a
                        className="mf-btn mf-btn--outline mf-btn--sm"
                        href={githubUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={
                          onOpenExternalUrl
                            ? (e) => {
                                e.preventDefault()
                                onOpenExternalUrl(githubUrl)
                              }
                            : undefined
                        }
                      >
                        View file on GitHub
                      </a>
                    ) : undefined
                  }
                />
              </div>
            )
          })()
        ) : !parsed || parsed.displayRows.length === 0 ? (
          <div className="mf-diff-state" data-testid="diff-empty-state">
            <EmptyState
              title="No textual changes"
              description="This file has no hunk lines to display."
            />
          </div>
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
            comments={comments}
          />
        ) : (
          <UnifiedDiffView
            rows={parsed.displayRows}
            filePath={file.path}
            activeStep={activeStep}
            aria-label={`Diff for ${file.path}`}
            mover={mover}
            comments={comments}
          />
        )}
      </div>
    </main>
  )
})
