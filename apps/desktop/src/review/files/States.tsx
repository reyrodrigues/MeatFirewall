import type { ErrorCode } from "@meatfirewall/shared"
import { Button, EmptyState, ErrorBanner, NoticeBanner, StatusPill } from "../../components"

/** The list while there is nothing in it. What to do about it is in the middle of the window. */
export function EmptyPrsState() {
  return (
    <p className="mf-list-empty" data-state="empty-prs">
      No pull requests yet. Until then, the grill is cold.
    </p>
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
  // The path of a tool is set under General.
  const section = isMissing ? "general" : "account"
  const cli = message?.includes("GitLab") ? "GitLab CLI" : "GitHub CLI"
  const title = isMissing ? `${cli} not found` : `${cli} is signed out`
  // The title says the problem, so only the way out goes under it. GitLab's own messages name its CLI and host.
  const body = message?.includes("GitLab") ? (
    message
  ) : (
    <>
      {isMissing ? (
        "Install it, or set its path in Settings."
      ) : (
        <>
          Run <code className="mono">gh auth login</code> in a terminal, then refresh.
        </>
      )}
      {compact && " Until then you see the last saved copy."}
    </>
  )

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
            <Button variant="ghost" size="sm" onClick={() => onOpenSettings(section)}>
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
              <Button variant="outline" size="sm" onClick={() => onOpenSettings(section)}>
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
      title="Offline"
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
      {message || "The pull request can't be reached. This is the last saved copy, which may be out of date."}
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
        title="The review engine stopped"
        description={message || "Restart it to go on reviewing, or open the logs to see what happened."}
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
