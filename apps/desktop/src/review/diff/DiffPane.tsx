import {
  isLargeFile,
  toAppError,
  type Brief,
  type BriefStep,
  type ChunkProgress,
  type FileRow,
} from "@meatfirewall/shared"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react"
import { onCoreRestarted, useCore, useEvent, useQuery } from "../../bridge"
import { cx, EmptyState, ErrorBanner, isSafeHttpsUrl, type SeverityLevel } from "../../components"
import { ChunkedDiffView } from "./ChunkedDiffView"
import type { DiffMover } from "./cursor"
import { FileHeader, type AskWhyContext } from "./FileHeader"
import { MovedFileView } from "./MovedFileView"
import { parseDiff } from "./parseDiff"
import { UnifiedDiffView } from "./UnifiedDiffView"
import "./diff.css"

export interface DiffPaneProps {
  prId: string | null
  file: FileRow | null
  /** Optional file brief (used for severity pill and large-file chunk titles). */
  brief?: Brief | null
  /** Active walkthrough step from the Brief pane (§5.1). */
  activeStep?: BriefStep | null
  /** Optional controlled chunk index for large files. */
  activeChunkIndex?: number
  /** Called whenever `files.diff` returns a `diffHash` for the displayed file (for `verdicts.set`). */
  onDiffHashChange?: (path: string, diffHash: string) => void
  /**
   * Called when a person moves to a chunk here. Without `activeChunkIndex` also with the starting
   * chunk of a large file, and when its progress changes.
   */
  onChunkChange?: (chunkIndex: number, progress: ChunkProgress | null, path: string) => void
  /** Called when a chunk brief finishes loading via `briefs.chunk`. */
  onChunkBriefLoaded?: (chunkIndex: number, brief: Brief) => void
  /** Called when focusing a chunk triggers prefetching of the next chunk (`chunkIndex + 1`). */
  onPrefetchChunk?: (nextChunkIndex: number) => void
  /** Called when the user clicks "Ask why" in the Touched-by header (§6 #8). */
  onAskWhy?: (ctx: AskWhyContext) => void
  /** Optional PR URL (e.g. https://github.com/owner/repo/pull/1) for linking to GitHub when no diff is returned. */
  prUrl?: string
  /** Optional head commit SHA to build a direct blob URL on GitHub for binary/oversized files. */
  headSha?: string
  /** Optional handler for opening external https URLs (defaults to standard anchor with rel="noopener noreferrer"). */
  onOpenExternalUrl?: (url: string) => void
  /** Optional handler for the "Open file" icon button. */
  onOpenFile?: (path: string) => void
  /** Optional bottom slot (e.g. Autopilot floating bar from WP 2C). */
  footer?: ReactNode
  className?: string
  /** Moves the line cursor. Null while no lines are on screen. */
  mover?: Ref<DiffMover>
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

export function DiffPane({
  prId,
  file,
  brief,
  activeStep,
  activeChunkIndex: controlledChunkIndex,
  onDiffHashChange,
  onChunkChange,
  onChunkBriefLoaded,
  onPrefetchChunk,
  onAskWhy,
  prUrl,
  headSha,
  onOpenExternalUrl,
  onOpenFile,
  footer,
  className,
  mover,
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

  useEvent("pr.updated", (payload) => {
    if (!prId || !file || payload.prId !== prId) return
    if (shouldFetch) void diffQuery.refetch()
    // Session discovery finishes after the PR first appears.
    void sessionsQuery.refetch()
  })

  const diffData = diffQuery.data
  const sessions = sessionsQuery.data?.sessions ?? []

  // Surface diffHash to parent / verdict controls whenever files.diff resolves.
  const lastHashRef = useRef<string>("")
  useEffect(() => {
    if (!file || !diffData?.diffHash) return
    const key = `${prId}:${file.path}:${diffData.diffHash}`
    if (lastHashRef.current !== key) {
      lastHashRef.current = key
      onDiffHashChange?.(file.path, diffData.diffHash)
    }
  }, [prId, file, diffData?.diffHash, onDiffHashChange])

  const parsed = useMemo(() => (diffData?.diff ? parseDiff(diffData.diff) : null), [diffData?.diff])

  const binaryDiff = /^(Binary files .* differ|GIT binary patch)$/m.test(diffData?.diff ?? "")

  const isLargeChunked = Boolean(
    file &&
      diffData &&
      diffData.chunks.length > 0 &&
      (diffData.large || file.large || isLargeFile(file)),
  )

  // What was chosen here, for one version of one file. It stands until the core sends
  // newer data about the file.
  const stateKey = `${prId}\u0000${filePath}\u0000${diffData?.diffHash ?? ""}`
  const [local, setLocal] = useState<{
    key: string
    index: number
    progress: ChunkProgress | null
    /** The answer it was chosen over; ignored while files.focus is still out. */
    data: typeof diffData
    pending: boolean
    seq: number
  } | null>(null)
  const seqRef = useRef(0)
  const dataRef = useRef(diffData)
  dataRef.current = diffData

  const held = local && local.key === stateKey && (local.pending || local.data === diffData) ? local : null
  const effectiveProgress = held ? held.progress : (diffData?.progress ?? null)
  const activeChunk = controlledChunkIndex ?? held?.index ?? effectiveProgress?.current ?? 0
  const chunkTotal = diffData?.chunks.length ?? 0
  const chunkShown = Boolean(prId && filePath && isLargeChunked && activeChunk >= 0 && activeChunk < chunkTotal)

  const onChunkBriefLoadedRef = useRef(onChunkBriefLoaded)
  onChunkBriefLoadedRef.current = onChunkBriefLoaded
  const onPrefetchChunkRef = useRef(onPrefetchChunk)
  onPrefetchChunkRef.current = onPrefetchChunk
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

  // Request the chunk brief and notify the next-chunk prefetch when a chunk is focused (§5.3).
  const [attempt, setAttempt] = useState(0)
  const [briefError, setBriefError] = useState<{ key: string; message: string } | null>(null)
  const briefKey = `${stateKey}\u0000${activeChunk}`
  useEffect(() => onCoreRestarted(client, () => setAttempt((n) => n + 1)), [client])
  useEffect(() => {
    if (!prId || !chunkShown) return
    let cancelled = false
    const failed = (message: string) => setBriefError({ key: briefKey, message })
    setBriefError(null)
    void client
      .call("briefs.chunk", { prId, path: filePath, chunkIndex: activeChunk })
      .then((res) => {
        if (cancelled) return
        if (res.brief.error) failed(res.brief.error)
        onChunkBriefLoadedRef.current?.(activeChunk, res.brief)
      })
      .catch((err) => {
        if (!cancelled) failed(toAppError(err).message)
      })

    if (activeChunk + 1 < chunkTotal) {
      onPrefetchChunkRef.current?.(activeChunk + 1)
    }

    return () => {
      cancelled = true
    }
  }, [briefKey, chunkShown, chunkTotal, client, attempt])

  const focusChunk = useCallback(
    (index: number, markReviewed?: number) => {
      if (!prId || !file) return
      const seq = ++seqRef.current
      setLocal({ key: stateKey, index, progress: effectiveProgress, data: dataRef.current, pending: true, seq })
      report(index, effectiveProgress)
      const settle = (progress?: ChunkProgress | null) =>
        setLocal((now) =>
          now?.seq === seq ? { ...now, progress: progress === undefined ? now.progress : progress, data: dataRef.current, pending: false } : now,
        )
      void client
        .call("files.focus", { prId, path: file.path, chunkIndex: index, ...(markReviewed === undefined ? {} : { markReviewed }) })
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

  const severity =
    brief && brief.severity >= 0 && brief.severity <= 5 ? (brief.severity as SeverityLevel) : undefined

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
        {footer}
      </main>
    )
  }

  return (
    <main className={cx("review-middle", "mf-diff-pane", className)} data-testid="diff-pane">
      <FileHeader
        file={file}
        sessions={sessions}
        severity={severity}
        large={isLargeChunked}
        chunkCount={diffData?.chunks.length ?? 0}
        activeChunkIndex={activeChunk}
        onAskWhy={onAskWhy}
        onOpenFile={onOpenFile}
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
          <>
            {briefError?.key === briefKey && (
              <ErrorBanner
                className="mf-chunk-brief-error"
                title={`Could not write the brief for chunk ${activeChunk + 1}`}
                message={briefError.message}
                onRetry={() => setAttempt((n) => n + 1)}
              />
            )}
          <ChunkedDiffView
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
          />
          </>
        ) : (
          <UnifiedDiffView
            rows={parsed.displayRows}
            filePath={file.path}
            activeStep={activeStep}
            aria-label={`Diff for ${file.path}`}
            mover={mover}
          />
        )}
      </div>

      {footer}
    </main>
  )
}
