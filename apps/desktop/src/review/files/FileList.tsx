import { useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react"
import type { Brief, FileRow } from "@meatfirewall/shared"
import { Button, DiffStats, SearchInput, SessionCountBadge, SeverityDot, cx } from "../../components"
import { computeFileCounts, filterFiles, getFileSeverity, isFileReviewed, orderReviewFiles } from "./ordering"

export interface FileListProps {
  files: ReadonlyArray<FileRow>
  briefs?: ReadonlyArray<Brief>
  /** Review order from core (`briefs.get` or `prs.get`): least severe first, low-touch last. */
  order?: ReadonlyArray<string>
  selectedPath: string | null
  autopilotPath?: string | null
  onSelectFile: (path: string) => void
  filterInputRef?: RefObject<HTMLInputElement | null>
  /** Optional controlled filter query. */
  filterQuery?: string
  onFilterQueryChange?: (query: string) => void
}

export function FileList({
  files,
  briefs = [],
  order,
  selectedPath,
  autopilotPath = null,
  onSelectFile,
  filterInputRef,
  filterQuery: controlledQuery,
  onFilterQueryChange,
}: FileListProps) {
  const [uncontrolledQuery, setUncontrolledQuery] = useState("")
  const query = controlledQuery ?? uncontrolledQuery
  const setQuery = (next: string) => {
    if (controlledQuery === undefined) setUncontrolledQuery(next)
    onFilterQueryChange?.(next)
  }

  const [movedExpanded, setMovedExpanded] = useState(false)
  const [lowTouchExpanded, setLowTouchExpanded] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)

  const briefsByPath = useMemo(() => {
    const map = new Map<string, Brief>()
    for (const b of briefs) {
      if (b.chunkIndex === undefined) map.set(b.path, b)
    }
    return map
  }, [briefs])

  // Real counts from the full file set (never hardcoded sample numbers per §7.1).
  const counts = useMemo(() => computeFileCounts(files), [files])

  const filtered = useMemo(() => filterFiles(files, query), [files, query])
  const { needsReview, movedFiles, lowTouchFiles } = useMemo(
    () => orderReviewFiles(filtered, briefsByPath, order),
    [filtered, briefsByPath, order],
  )

  const isFiltering = query.trim().length > 0
  const showMovedItems = movedExpanded || (isFiltering && movedFiles.length > 0)
  const showLowTouchItems = lowTouchExpanded || (isFiltering && lowTouchFiles.length > 0)

  const visibleOrder = useMemo(() => {
    const paths: string[] = needsReview.map((f) => f.path)
    if (showMovedItems) paths.push(...movedFiles.map((f) => f.path))
    if (showLowTouchItems) paths.push(...lowTouchFiles.map((f) => f.path))
    return paths
  }, [needsReview, movedFiles, lowTouchFiles, showMovedItems, showLowTouchItems])

  const handleListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (visibleOrder.length === 0) return
    const active = document.activeElement as HTMLElement | null
    const currentPath = active?.getAttribute("data-file-path")
    if (!currentPath) return

    const idx = visibleOrder.indexOf(currentPath)
    if (idx === -1) return

    let nextIdx = -1
    if (e.key === "ArrowDown" || e.key === "j") {
      nextIdx = Math.min(visibleOrder.length - 1, idx + 1)
    } else if (e.key === "ArrowUp" || e.key === "k") {
      nextIdx = Math.max(0, idx - 1)
    } else if (e.key === "Home") {
      nextIdx = 0
    } else if (e.key === "End") {
      nextIdx = visibleOrder.length - 1
    }

    if (nextIdx !== -1 && nextIdx !== idx) {
      e.preventDefault()
      const nextPath = visibleOrder[nextIdx]
      if (!nextPath) return
      const target = listRef.current?.querySelector<HTMLButtonElement>(
        `button[data-file-path="${CSS.escape(nextPath)}"]`,
      )
      target?.focus()
      onSelectFile(nextPath)
    }
  }

  return (
    <>
      <div className="summary-strip" data-testid="file-summary-strip">
        <span>
          <b>{counts.totalFiles}</b> {counts.totalFiles === 1 ? "file" : "files"} · <b>{counts.needsReviewCount}</b> need
          review
        </span>
        <DiffStats additions={counts.totalAdditions} deletions={counts.totalDeletions} />
      </div>

      <div className="mf-files-filter">
        <SearchInput
          ref={filterInputRef}
          size="sm"
          value={query}
          onValueChange={setQuery}
          placeholder="Filter files…"
          aria-label="Filter files"
          shortcut="⌘F"
        />
      </div>

      <div
        ref={listRef}
        className="files"
        role="listbox"
        aria-label="Pull request files"
        onKeyDown={handleListKeyDown}
      >
        {isFiltering && filtered.length === 0 ? (
          <div className="mf-filter-empty" role="status">
            <span>No files match &ldquo;{query.trim()}&rdquo;</span>
            <Button variant="ghost" size="sm" onClick={() => setQuery("")}>
              Clear filter
            </Button>
          </div>
        ) : (
          <>
            {needsReview.length > 0 && (
              <>
                <div className="section-label">
                  Needs review <span className="count">· least severe first</span>
                  <span style={{ flex: 1 }} />
                  <span className="count" data-testid="reviewed-progress">
                    {counts.reviewedCount} / {counts.needsReviewCount}
                  </span>
                </div>

                {needsReview.map((file) => {
                  const isCurrent = file.path === selectedPath
                  const isAutopilot = autopilotPath === file.path
                  const severity = getFileSeverity(file, briefsByPath.get(file.path))
                  const reviewed = isFileReviewed(file)
                  const isChanges = !file.verdictStale && file.verdict?.verdict === "changes"

                  return (
                    <button
                      key={file.path}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      data-file-path={file.path}
                      data-autopilot={isAutopilot ? "true" : undefined}
                      data-stale-verdict={file.verdictStale ? "true" : undefined}
                      className={cx("mf-file-row", isCurrent && "is-current")}
                      onClick={() => onSelectFile(file.path)}
                    >
                      {isAutopilot && (
                        <span className="mf-file-row__ptr" title="Autopilot position" aria-label="Autopilot position">
                          <svg width="8" height="10" viewBox="0 0 8 10" fill="currentColor" aria-hidden="true">
                            <path d="M0 0l8 5-8 5z" />
                          </svg>
                        </span>
                      )}

                      {severity !== undefined ? (
                        <SeverityDot severity={severity} />
                      ) : (
                        <span className="mf-file-row__pending-dot" title="Brief pending" aria-label="Brief pending" />
                      )}

                      <div className="mf-file-row__body">
                        <div className="mf-file-row__top">
                          <span className="mf-file-row__path" title={file.path}>
                            {file.path}
                          </span>
                        </div>
                        {file.verdictStale && (
                          <span className="mf-file-row__stale">Changed since your verdict</span>
                        )}
                      </div>

                      <DiffStats additions={file.additions} deletions={file.deletions} />

                      {file.large && file.progress && (
                        <span
                          className="mf-file-row__prog"
                          title={`${file.progress.reviewed.length} of ${file.progress.total} chunks reviewed`}
                        >
                          {file.progress.reviewed.length}/{file.progress.total}
                        </span>
                      )}

                      <SessionCountBadge count={file.sessionCount} />

                      {isChanges ? (
                        <span className="mf-file-row__changes" title="Changes requested" aria-label="Changes requested">
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                            <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                          </svg>
                        </span>
                      ) : reviewed ? (
                        <span className="mf-file-row__check" title="Reviewed" aria-label="Reviewed">
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
                            <path d="m5 13 4 4L19 7" />
                          </svg>
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </>
            )}

            {(movedFiles.length > 0 || lowTouchFiles.length > 0) && (
              <div className="collapsed-group">
                {movedFiles.length > 0 && (
                  <div data-testid="moved-files-group">
                    <button
                      type="button"
                      className="mf-group-toggle"
                      aria-expanded={showMovedItems}
                      onClick={() => setMovedExpanded((v) => !v)}
                    >
                      <svg
                        className="mf-group-toggle__chev"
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
                      <span>Moved without changes</span>
                      <span className="mf-group-toggle__n">({movedFiles.length})</span>
                      <span className="mf-group-toggle__spacer" />
                    </button>

                    {showMovedItems && (
                      <div className="mf-group-items">
                        {movedFiles.map((file) => {
                          const isCurrent = file.path === selectedPath
                          const label = file.previousPath ? `${file.previousPath} → ${file.path}` : file.path
                          return (
                            <button
                              key={file.path}
                              type="button"
                              role="option"
                              aria-selected={isCurrent}
                              data-file-path={file.path}
                              className={cx("mf-file-row", "mf-moved-row", isCurrent && "is-current")}
                              title={label}
                              onClick={() => onSelectFile(file.path)}
                            >
                              <span className="mf-moved-row__paths">
                                {file.previousPath && (
                                  <>
                                    <span className="mf-moved-row__old">{file.previousPath}</span>
                                    <span className="mf-moved-row__arrow" aria-hidden="true">
                                      →
                                    </span>
                                  </>
                                )}
                                <span className="mf-moved-row__new">{file.path}</span>
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                {lowTouchFiles.length > 0 && (
                  <div data-testid="low-touch-group">
                    <button
                      type="button"
                      className="mf-group-toggle"
                      aria-expanded={showLowTouchItems}
                      onClick={() => setLowTouchExpanded((v) => !v)}
                    >
                      <svg
                        className="mf-group-toggle__chev"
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
                      <span>Low-touch files</span>
                      <span className="mf-group-toggle__n">({lowTouchFiles.length})</span>
                      <span className="mf-group-toggle__spacer" />
                      <DiffStats additions={counts.lowTouchAdditions} deletions={counts.lowTouchDeletions} />
                    </button>

                    {showLowTouchItems && (
                      <div className="mf-group-items">
                        {lowTouchFiles.map((file) => {
                          const isCurrent = file.path === selectedPath
                          return (
                            <button
                              key={file.path}
                              type="button"
                              role="option"
                              aria-selected={isCurrent}
                              data-file-path={file.path}
                              className={cx("mf-file-row", isCurrent && "is-current")}
                              onClick={() => onSelectFile(file.path)}
                            >
                              <SeverityDot severity={0} />
                              <div className="mf-file-row__body">
                                <span className="mf-file-row__path" title={file.path}>
                                  {file.path}
                                </span>
                                {file.lowTouchReason && (
                                  <span className="mf-file-row__sub">{file.lowTouchReason}</span>
                                )}
                              </div>
                              <DiffStats additions={file.additions} deletions={file.deletions} />
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </>
  )
}
