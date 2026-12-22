import type { ErrorCode } from "@meatfirewall/shared"
import { Button, EmptyState, ErrorBanner, NoticeBanner, StatusPill } from "../../components"

export interface EmptyPrsStateProps {
  onAddPr: () => void
  onOpenSettings?: (section?: string) => void
}

/** Empty state when MeatFirewall has no pull requests yet (§7.2). */
export function EmptyPrsState({ onAddPr, onOpenSettings }: EmptyPrsStateProps) {
  return (
    <div className="mf-state-wrap" data-state="empty-prs">
      <EmptyState
        icon={
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="6" cy="5" r="2.5" />
            <circle cx="6" cy="19" r="2.5" />
            <circle cx="18" cy="19" r="2.5" />
            <path d="M6 7.5v9M18 16.5V9a4 4 0 0 0-4-4h-3" />
          </svg>
        }
        title="No pull requests yet"
        description="Pull requests appear automatically when an agent runs gh pr create, or paste a GitHub PR URL to review it now. Until then, the grill is cold."
        actions={
          <>
            <Button variant="primary" size="sm" onClick={onAddPr}>
              Add PR
            </Button>
            {onOpenSettings && (
              <Button variant="ghost" size="sm" onClick={() => onOpenSettings("agents")}>
                Agent hooks
              </Button>
            )}
          </>
        }
      />
    </div>
  )
}

export interface GhStatusStateProps {
  code: Extract<ErrorCode, "tool_missing" | "gh_unauthenticated">
  message?: string
  compact?: boolean
  onRefresh?: () => void
  onOpenSettings?: (section?: string) => void
}

/**
 * Shown when GitHub CLI (`gh`) is missing or signed out (§7.2).
 * Renders as a compact banner when cached PR data is still available, or a full state otherwise.
 */
export function GhStatusState({ code, message, compact = false, onRefresh, onOpenSettings }: GhStatusStateProps) {
  const isMissing = code === "tool_missing"
  const title = isMissing ? "GitHub CLI (gh) not found" : "GitHub CLI is signed out"
  const defaultMsg = isMissing
    ? "Install GitHub CLI (gh) or set its path in Settings to load pull requests."
    : "Run `gh auth login` in your terminal, then refresh."
  const body = message || defaultMsg

  if (compact) {
    return (
      <ErrorBanner
        className="mf-left-banner"
        title={title}
        message={body}
        code={code}
        onRetry={onRefresh}
        retryLabel="Refresh"
        action={
          onOpenSettings ? (
            <Button variant="ghost" size="sm" onClick={() => onOpenSettings("github")}>
              Settings
            </Button>
          ) : undefined
        }
      />
    )
  }

  return (
    <div className="mf-state-wrap" data-state={code}>
      <EmptyState
        icon={
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 8v5M12 16h.01" />
          </svg>
        }
        title={title}
        description={body}
        actions={
          <>
            {onRefresh && (
              <Button variant="primary" size="sm" onClick={onRefresh}>
                Refresh
              </Button>
            )}
            {onOpenSettings && (
              <Button variant="outline" size="sm" onClick={() => onOpenSettings("github")}>
                Open Settings
              </Button>
            )}
          </>
        }
      />
    </div>
  )
}

export interface OfflineBannerProps {
  message?: string
  onRefresh?: () => void
  refreshing?: boolean
}

/** Shown when GitHub cannot be reached and cached PR data is displayed (§6 #7, §7.2). */
export function OfflineBanner({ message, onRefresh, refreshing = false }: OfflineBannerProps) {
  return (
    <NoticeBanner
      variant="warn"
      className="mf-left-banner"
      title="Offline · Cached data"
      action={
        onRefresh ? (
          <Button variant="ghost" size="sm" loading={refreshing} onClick={onRefresh}>
            Retry
          </Button>
        ) : (
          <StatusPill status="stale" />
        )
      }
    >
      {message || "Can't reach GitHub. Showing the last saved copy (may be stale)."}
    </NoticeBanner>
  )
}

export interface CoreStoppedStateProps {
  message?: string
  onRestart?: () => void
  onOpenLogs?: () => void
  restarting?: boolean
}

/** Shown when the meatfirewall-core sidecar stopped or crashed (§4.1, §7.2). */
export function CoreStoppedState({ message, onRestart, onOpenLogs, restarting = false }: CoreStoppedStateProps) {
  return (
    <div className="mf-state-wrap" data-state="core-stopped" role="alert">
      <EmptyState
        icon={
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
          </svg>
        }
        title="MeatFirewall core stopped"
        description={
          message ||
          "The background review engine exited unexpectedly. Restart it to continue reviewing, or open logs to see what happened."
        }
        actions={
          <>
            {onRestart && (
              <Button variant="primary" size="sm" loading={restarting} onClick={onRestart}>
                Restart
              </Button>
            )}
            {onOpenLogs && (
              <Button variant="outline" size="sm" onClick={onOpenLogs}>
                Open logs
              </Button>
            )}
          </>
        }
      />
    </div>
  )
}

/** Loading skeleton for the left pane while PR list or PR details are fetching. */
export function LeftPaneLoadingState({ label = "Loading pull requests…" }: { label?: string }) {
  return (
    <div className="mf-skeleton-list" role="status" aria-live="polite" aria-label={label} data-state="loading">
      <div className="mf-skeleton-row" style={{ width: "86%" }} />
      <div className="mf-skeleton-row" style={{ width: "74%" }} />
      <div className="mf-skeleton-row" style={{ width: "92%" }} />
      <div className="mf-skeleton-row" style={{ width: "68%" }} />
      <div className="mf-skeleton-row" style={{ width: "80%" }} />
    </div>
  )
}
