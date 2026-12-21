import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useCore, useEvent, useQuery } from "../../bridge"
import { ErrorBanner } from "../../components"
import { FileList } from "./FileList"
import { computeFileCounts } from "./ordering"
import { PrPicker } from "./PrPicker"
import { CoreStoppedState, EmptyPrsState, GhStatusState, LeftPaneLoadingState, OfflineBanner } from "./States"
import "./files.css"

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

  const selectedPrId = useMemo(() => {
    const candidate = controlledPrId !== undefined ? controlledPrId : uncontrolledPrId
    if (candidate && prs.some((p) => p.id === candidate)) return candidate
    return prs[0]?.id ?? null
  }, [controlledPrId, uncontrolledPrId, prs])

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

  // Live updates from core events
  useEvent("prs.changed", () => {
    void prsQuery.refetch()
  })
  useEvent("capture.received", () => {
    void prsQuery.refetch()
  })
  useEvent("pr.updated", ({ prId }) => {
    if (prId === selectedPrId) {
      void prViewQuery.refetch()
      void briefsQuery.refetch()
    }
  })
  useEvent("brief.updated", ({ prId }) => {
    if (prId === selectedPrId) void briefsQuery.refetch()
  })
  useEvent("briefs.progress", ({ prId }) => {
    if (prId === selectedPrId) void briefsQuery.refetch()
  })

  // Keyboard shortcuts (§7.2): ⌘N add PR, ⌘F filter files
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === "n" && !e.shiftKey) {
        e.preventDefault()
        setAddOpen(true)
        requestAnimationFrame(() => addInputRef.current?.focus())
      } else if (key === "f" && !e.shiftKey) {
        if (filterInputRef.current) {
          e.preventDefault()
          filterInputRef.current.focus()
          filterInputRef.current.select()
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [])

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
          onAddPr={() => {
            setAddOpen(true)
            requestAnimationFrame(() => addInputRef.current?.focus())
          }}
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
