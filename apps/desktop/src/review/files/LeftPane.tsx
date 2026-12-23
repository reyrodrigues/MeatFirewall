import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react"
import { flushSync } from "react-dom"
import type { AppError, Brief, PRSummary, PRView } from "@meatfirewall/shared"
import { ErrorBanner } from "../../components"
import { FileList } from "./FileList"
import { computeFileCounts } from "./ordering"
import { PrPicker } from "./PrPicker"
import { EmptyPrsState, GhStatusState, LeftPaneLoadingState, OfflineBanner } from "./States"
import { hasCommandKey } from "../../platform.ts"
import "./files.css"

/** The pane's keyboard actions, for native menu items that call them. */
export interface LeftPaneHandle {
  /** Opens the Add PR form and focuses its field. */
  openAddPr(): void
  /** Focuses the file filter and selects what is in it. Does nothing without a file list. */
  focusFilter(): void
}

const EMPTY_PRS: readonly PRSummary[] = []

export interface LeftPaneProps {
  /** Shared PR list owned by the parent (`usePrData`). */
  prs?: readonly PRSummary[]
  prsLoading?: boolean
  /** GitHub is still being asked for the first ones. */
  checking?: boolean
  prsError?: AppError
  selectedPrId: string | null
  onSelectPr: (prId: string | null) => void
  /** Active PR view owned by the parent (`usePrData`). */
  prView?: PRView
  prViewLoading?: boolean
  prViewError?: AppError
  /** File briefs owned by the parent (`useBriefs`). */
  briefs?: readonly Brief[]
  /** Review order (`briefs.order` or `prView.order`). */
  order?: readonly string[]
  selectedFilePath: string | null
  onSelectFile: (path: string) => void
  /** Only the files that this session touched. */
  session?: { sessionId: string; label: string } | null
  onClearSession?: () => void
  /** Overrides `prView.pr.autopilotPath` when autopilot state is managed by a parent. */
  autopilotPath?: string | null
  refreshing?: boolean
  onAddPr: (url: string) => Promise<void>
  onRefreshPr: () => Promise<void>
  onClosePr: (prId: string) => Promise<void>
  onRetryList?: () => void
  onRetryView?: () => void
  onOpenSettings?: (section?: string) => void
  /** Optional footer slot (e.g. WP 2E verdict buttons bar). */
  footer?: ReactNode
  className?: string
  /** False switches off the window's ⌘N and ⌘F listeners, for when menu items own them. */
  shortcuts?: boolean
  ref?: Ref<LeftPaneHandle>
}

/** Pure view over shared PR & brief state owned by `ReviewWindow`. */
export const LeftPane = memo(function LeftPane({
  prs = EMPTY_PRS,
  prsLoading = false,
  checking = false,
  prsError,
  selectedPrId,
  onSelectPr,
  prView,
  prViewLoading = false,
  prViewError,
  briefs,
  order,
  selectedFilePath,
  onSelectFile,
  session,
  onClearSession,
  autopilotPath: controlledAutopilotPath,
  refreshing = false,
  onAddPr,
  onRefreshPr,
  onClosePr,
  onRetryList,
  onRetryView,
  onOpenSettings,
  footer,
  className,
  shortcuts = true,
  ref,
}: LeftPaneProps) {
  const [addOpen, setAddOpen] = useState(false)

  const addInputRef = useRef<HTMLInputElement | null>(null)
  const filterInputRef = useRef<HTMLInputElement | null>(null)

  const openAddPr = useCallback(() => {
    // PrPicker focuses the field as it appears; this is for one that is already open.
    flushSync(() => setAddOpen(true))
    addInputRef.current?.focus()
  }, [])
  const focusFilter = useCallback(() => {
    filterInputRef.current?.focus()
    filterInputRef.current?.select()
  }, [])
  useImperativeHandle(ref, () => ({ openAddPr, focusFilter }), [openAddPr, focusFilter])

  // Keyboard shortcuts (§7.2): ⌘N add PR, ⌘F filter files.
  useEffect(() => {
    if (!shortcuts) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!hasCommandKey(e) || e.shiftKey || e.defaultPrevented) return
      const key = e.key.toLowerCase()
      if (key === "n") {
        e.preventDefault()
        openAddPr()
      } else if (key === "f" && filterInputRef.current) {
        e.preventDefault()
        focusFilter()
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [shortcuts, openAddPr, focusFilter])

  const activeCounts = useMemo(() => {
    if (!prView) return undefined
    const c = computeFileCounts(prView.files)
    return { files: c.totalFiles, additions: c.totalAdditions, deletions: c.totalDeletions }
  }, [prView])

  const resolvedAutopilotPath =
    controlledAutopilotPath !== undefined ? controlledAutopilotPath : (prView?.pr.autopilotPath ?? null)

  const listErrorCode = prsError?.code
  const isListGhError = listErrorCode === "tool_missing" || listErrorCode === "gh_unauthenticated"

  const viewErrorCode = prView?.error?.code ?? prViewError?.code
  const isViewGhError = viewErrorCode === "tool_missing" || viewErrorCode === "gh_unauthenticated"

  return (
    <aside className={`mf-left-pane review-left ${className ?? ""}`.trim()} aria-label="Pull requests and files">
      <PrPicker
        prs={prs}
        selectedPrId={selectedPrId}
        activeView={prView}
        onSelectPr={onSelectPr}
        onAddPr={onAddPr}
        onRefreshPr={onRefreshPr}
        onClosePr={onClosePr}
        refreshing={refreshing}
        addOpen={addOpen}
        onAddOpenChange={setAddOpen}
        addInputRef={addInputRef}
        activeCounts={activeCounts}
      />

      {(prsLoading || checking) && prs.length === 0 ? (
        <LeftPaneLoadingState label="Loading pull requests…" />
      ) : isListGhError && prs.length === 0 ? (
        <GhStatusState
          code={listErrorCode}
          message={prsError?.message}
          onRefresh={onRetryList}
          onOpenSettings={onOpenSettings}
        />
      ) : prsError && prs.length === 0 ? (
        <div className="mf-state-wrap">
          <ErrorBanner
            title="Could not load pull requests"
            message={prsError.message}
            code={prsError.code}
            onRetry={onRetryList}
          />
        </div>
      ) : prs.length === 0 ? (
        <EmptyPrsState />
      ) : (
        <>
          {prView?.stale && (
            <OfflineBanner
              message={prView.error?.message}
              onRefresh={() => void onRefreshPr()}
              refreshing={refreshing}
            />
          )}

          {isViewGhError && (
            <GhStatusState
              code={viewErrorCode}
              message={prView?.error?.message ?? prViewError?.message}
              compact={Boolean(prView && prView.files.length > 0)}
              onRefresh={() => void onRefreshPr()}
              onOpenSettings={onOpenSettings}
            />
          )}

          {prViewLoading && !prView ? (
            <LeftPaneLoadingState label="Loading files…" />
          ) : prViewError && !prView && !isViewGhError ? (
            <div className="mf-state-wrap">
              <ErrorBanner
                title="Could not load pull request"
                message={prViewError.message}
                code={prViewError.code}
                onRetry={onRetryView}
              />
            </div>
          ) : prView ? (
            <FileList
              files={prView.files}
              briefs={briefs}
              order={order && order.length > 0 ? order : prView.order}
              ranked={Boolean(prView.writtenContext?.order?.length)}
              selectedPath={selectedFilePath}
              autopilotPath={resolvedAutopilotPath}
              onSelectFile={onSelectFile}
              session={session}
              onClearSession={onClearSession}
              filterInputRef={filterInputRef}
            />
          ) : null}
        </>
      )}

      {footer}
    </aside>
  )
})
