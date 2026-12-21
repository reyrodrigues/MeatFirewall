import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react"
import { flushSync } from "react-dom"
import { useCore, useEvent, useQuery } from "../../bridge"
import { ErrorBanner } from "../../components"
import { FileList } from "./FileList"
import { computeFileCounts } from "./ordering"
import { PrPicker } from "./PrPicker"
import { CoreStoppedState, EmptyPrsState, GhStatusState, LeftPaneLoadingState, OfflineBanner } from "./States"
import "./files.css"

/** The pane's keyboard actions, for native menu items that call them. */
export interface LeftPaneHandle {
  /** Opens the Add PR form and focuses its field. */
  openAddPr(): void
  /** Focuses the file filter and selects what is in it. Does nothing without a file list. */
  focusFilter(): void
}

export interface LeftPaneProps {
  /** Controlled selected PR id. If omitted, LeftPane manages selection internally. */
  selectedPrId?: string | null
  onSelectPr?: (prId: string | null) => void
  /** Controlled selected file path. If omitted, LeftPane manages selection internally. */
  selectedFilePath?: string | null
  onSelectFile?: (path: string) => void
  /** Overrides `prView.pr.autopilotPath` when autopilot state is managed by a parent. */
  autopilotPath?: string | null
  /** Set true by the shell when the sidecar core is stopped/crashed (§4.1, §7.2). */
  coreStopped?: boolean
  coreError?: string
  onRestartCore?: () => void
  onOpenLogs?: () => void
  onOpenSettings?: (section?: string) => void
  /** Optional footer slot (e.g. WP 2E verdict buttons bar). */
  footer?: ReactNode
  className?: string
  /** False switches off the window's ⌘N and ⌘F listeners, for when menu items own them. */
  shortcuts?: boolean
  ref?: Ref<LeftPaneHandle>
}

export function LeftPane({
  selectedPrId: controlledPrId,
  onSelectPr,
  selectedFilePath: controlledFilePath,
  onSelectFile,
  autopilotPath: controlledAutopilotPath,
  coreStopped = false,
  coreError,
  onRestartCore,
  onOpenLogs,
  onOpenSettings,
  footer,
  className,
  shortcuts = true,
  ref,
}: LeftPaneProps) {
  const core = useCore()
  const [uncontrolledPrId, setUncontrolledPrId] = useState<string | null>(null)
  const [uncontrolledFilePath, setUncontrolledFilePath] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const addInputRef = useRef<HTMLInputElement | null>(null)
  const filterInputRef = useRef<HTMLInputElement | null>(null)

  const prsQuery = useQuery("prs.list", {}, { enabled: !coreStopped })
  const prs = prsQuery.data?.prs ?? []

  const wantedPrId = controlledPrId !== undefined ? controlledPrId : uncontrolledPrId
  const listed = prsQuery.data !== undefined
  const wantedMissing = listed && Boolean(wantedPrId) && !prs.some((p) => p.id === wantedPrId)
  // A PR missing from the list may only be newer than it, so the list is asked once more first.
  const [recheckedPr, setRecheckedPr] = useState<string | null>(null)
  const gone = wantedMissing && recheckedPr === wantedPrId && !prsQuery.loading
  const selectedPrId = !listed ? null : wantedPrId && !gone ? wantedPrId : (prs[0]?.id ?? null)

  useEffect(() => {
    if (!wantedMissing) {
      if (listed) setRecheckedPr(null)
    } else if (!prsQuery.loading && recheckedPr !== wantedPrId) {
      setRecheckedPr(wantedPrId)
      void prsQuery.refetch()
    }
  }, [wantedMissing, listed, wantedPrId, recheckedPr, prsQuery.loading, prsQuery.refetch])

  const selectPr = useCallback(
    (nextId: string | null) => {
      if (controlledPrId === undefined) setUncontrolledPrId(nextId)
      onSelectPr?.(nextId)
    },
    [controlledPrId, onSelectPr],
  )

  const prViewQuery = useQuery("prs.get", { prId: selectedPrId ?? "" }, { enabled: !coreStopped && Boolean(selectedPrId) })
  const briefsQuery = useQuery("briefs.get", { prId: selectedPrId ?? "" }, { enabled: !coreStopped && Boolean(selectedPrId) })

  const prView = prViewQuery.data
  const briefsState = briefsQuery.data

  const selectedFilePath = useMemo(() => {
    const candidate = controlledFilePath !== undefined ? controlledFilePath : uncontrolledFilePath
    if (candidate && prView?.files.some((f) => f.path === candidate)) return candidate
    if (prView?.pr.autopilotPath && prView.files.some((f) => f.path === prView.pr.autopilotPath)) {
      return prView.pr.autopilotPath
    }
    return prView?.order[0] ?? prView?.files[0]?.path ?? null
  }, [controlledFilePath, uncontrolledFilePath, prView])

  const selectFile = useCallback(
    (path: string) => {
      if (controlledFilePath === undefined) setUncontrolledFilePath(path)
      onSelectFile?.(path)
    },
    [controlledFilePath, onSelectFile],
  )

  // A choice made here is told to the parent, or the other panes would show something else.
  const reportedPr = useRef<string | null>(null)
  useEffect(() => {
    if (!listed || prsQuery.loading) return
    if (selectedPrId === wantedPrId) {
      reportedPr.current = null
      return
    }
    const report = `${wantedPrId}>${selectedPrId}`
    if (reportedPr.current === report) return
    reportedPr.current = report
    selectPr(selectedPrId)
  }, [listed, prsQuery.loading, selectedPrId, wantedPrId, selectPr])

  const wantedFilePath = controlledFilePath !== undefined ? controlledFilePath : uncontrolledFilePath
  const viewSettled = prView !== undefined && !prViewQuery.loading
  const reportedFile = useRef<string | null>(null)
  useEffect(() => {
    if (!viewSettled || !selectedFilePath) return
    if (selectedFilePath === wantedFilePath) {
      reportedFile.current = null
      return
    }
    const report = `${selectedPrId}|${wantedFilePath}>${selectedFilePath}`
    if (reportedFile.current === report) return
    reportedFile.current = report
    selectFile(selectedFilePath)
  }, [viewSettled, selectedPrId, selectedFilePath, wantedFilePath, selectFile])

  // Live updates from core events. One change often arrives as several events at once, so
  // what they ask for is collected and fetched once. useQuery drops answers that are overtaken.
  const due = useRef(new Set<() => Promise<void>>())
  const refetch = (...queries: { refetch: () => Promise<void> }[]) => {
    if (due.current.size === 0) {
      queueMicrotask(() => {
        const run = [...due.current]
        due.current.clear()
        for (const one of run) void one()
      })
    }
    for (const q of queries) due.current.add(q.refetch)
  }
  const shown = selectedPrId ? [prViewQuery, briefsQuery] : []
  useEvent("prs.changed", () => refetch(prsQuery, ...shown))
  useEvent("capture.received", () => refetch(prsQuery))
  useEvent("pr.updated", ({ prId }) => {
    if (prId === selectedPrId) refetch(...shown)
  })
  useEvent("brief.updated", ({ prId }) => {
    if (prId === selectedPrId) refetch(briefsQuery)
  })
  useEvent("briefs.progress", ({ prId }) => {
    if (prId === selectedPrId) refetch(briefsQuery)
  })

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

  // Keyboard shortcuts (§7.2): ⌘N add PR, ⌘F filter files. Never Ctrl: Ctrl+N and Ctrl+F move
  // the caret in every macOS text field.
  useEffect(() => {
    if (!shortcuts || coreStopped) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return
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
  }, [shortcuts, coreStopped, openAddPr, focusFilter])

  const handleAddPr = useCallback(
    async (url: string) => {
      const { prId } = await core.call("prs.add", { url })
      await prsQuery.refetch()
      selectPr(prId)
    },
    [core, prsQuery, selectPr],
  )

  const handleRefreshPr = useCallback(async () => {
    if (!selectedPrId) {
      await prsQuery.refetch()
      return
    }
    setRefreshing(true)
    try {
      await core.call("prs.refresh", { prId: selectedPrId })
      await Promise.all([prViewQuery.refetch(), briefsQuery.refetch(), prsQuery.refetch()])
    } finally {
      setRefreshing(false)
    }
  }, [core, selectedPrId, prViewQuery, briefsQuery, prsQuery])

  const handleRemovePr = useCallback(
    async (prId: string) => {
      await core.call("prs.remove", { prId })
      await prsQuery.refetch()
      if (prId === selectedPrId) {
        const remaining = prs.filter((p) => p.id !== prId)
        selectPr(remaining[0]?.id ?? null)
      }
    },
    [core, prsQuery, prs, selectedPrId, selectPr],
  )

  const activeCounts = useMemo(() => {
    if (!prView) return undefined
    const c = computeFileCounts(prView.files)
    return { files: c.totalFiles, additions: c.totalAdditions, deletions: c.totalDeletions }
  }, [prView])

  const resolvedAutopilotPath =
    controlledAutopilotPath !== undefined ? controlledAutopilotPath : (prView?.pr.autopilotPath ?? null)

  if (coreStopped) {
    return (
      <aside className={`mf-left-pane review-left ${className ?? ""}`.trim()} aria-label="Pull requests and files">
        <CoreStoppedState message={coreError} onRestart={onRestartCore} onOpenLogs={onOpenLogs} />
      </aside>
    )
  }

  const listErrorCode = prsQuery.error?.code
  const isListGhError = listErrorCode === "tool_missing" || listErrorCode === "gh_unauthenticated"

  const viewErrorCode = prView?.error?.code ?? prViewQuery.error?.code
  const isViewGhError = viewErrorCode === "tool_missing" || viewErrorCode === "gh_unauthenticated"

  return (
    <aside className={`mf-left-pane review-left ${className ?? ""}`.trim()} aria-label="Pull requests and files">
      <PrPicker
        prs={prs}
        selectedPrId={selectedPrId}
        activeView={prView}
        onSelectPr={(id) => selectPr(id)}
        onAddPr={handleAddPr}
        onRefreshPr={handleRefreshPr}
        onRemovePr={handleRemovePr}
        refreshing={refreshing}
        addOpen={addOpen}
        onAddOpenChange={setAddOpen}
        addInputRef={addInputRef}
        activeCounts={activeCounts}
      />

      {prsQuery.loading && prs.length === 0 ? (
        <LeftPaneLoadingState label="Loading pull requests…" />
      ) : isListGhError && prs.length === 0 ? (
        <GhStatusState
          code={listErrorCode}
          message={prsQuery.error?.message}
          onRefresh={() => void prsQuery.refetch()}
          onOpenSettings={onOpenSettings}
        />
      ) : prsQuery.error && prs.length === 0 ? (
        <div className="mf-state-wrap">
          <ErrorBanner
            title="Could not load pull requests"
            message={prsQuery.error.message}
            code={prsQuery.error.code}
            onRetry={() => void prsQuery.refetch()}
          />
        </div>
      ) : prs.length === 0 ? (
        <EmptyPrsState
          onAddPr={openAddPr}
          onOpenSettings={onOpenSettings}
        />
      ) : (
        <>
          {prView?.stale && (
            <OfflineBanner
              message={prView.error?.message}
              onRefresh={() => void handleRefreshPr()}
              refreshing={refreshing}
            />
          )}

          {isViewGhError && (
            <GhStatusState
              code={viewErrorCode}
              message={prView?.error?.message ?? prViewQuery.error?.message}
              compact={Boolean(prView && prView.files.length > 0)}
              onRefresh={() => void handleRefreshPr()}
              onOpenSettings={onOpenSettings}
            />
          )}

          {prViewQuery.loading && !prView ? (
            <LeftPaneLoadingState label="Loading files…" />
          ) : prViewQuery.error && !prView && !isViewGhError ? (
            <div className="mf-state-wrap">
              <ErrorBanner
                title="Could not load pull request"
                message={prViewQuery.error.message}
                code={prViewQuery.error.code}
                onRetry={() => void prViewQuery.refetch()}
              />
            </div>
          ) : prView ? (
            <FileList
              files={prView.files}
              briefs={briefsState?.briefs}
              order={briefsState?.order.length ? briefsState.order : prView.order}
              selectedPath={selectedFilePath}
              autopilotPath={resolvedAutopilotPath}
              onSelectFile={selectFile}
              filterInputRef={filterInputRef}
            />
          ) : null}
        </>
      )}

      {footer}
    </aside>
  )
}
