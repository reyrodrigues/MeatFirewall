import type { ReactNode } from "react"
import { cx } from "./cx"
import { Badge } from "./Badge"
import { Button, IconButton } from "./Button"

export interface EmptyStateProps {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}

export function EmptyState({ icon, title, description, actions, className }: EmptyStateProps) {
  return (
    <div className={cx("mf-empty", className)}>
      {icon && (
        <div className="mf-empty__icon" aria-hidden="true">
          {icon}
        </div>
      )}
      <h3 className="mf-empty__title">{title}</h3>
      {description && <p className="mf-empty__desc">{description}</p>}
      {actions && <div className="mf-empty__actions">{actions}</div>}
    </div>
  )
}

export interface ErrorBannerProps {
  title?: ReactNode
  message: ReactNode
  code?: string
  onRetry?: () => void
  retryLabel?: string
  onDismiss?: () => void
  action?: ReactNode
  className?: string
}

export function ErrorBanner({
  title,
  message,
  code,
  onRetry,
  retryLabel = "Retry",
  onDismiss,
  action,
  className,
}: ErrorBannerProps) {
  return (
    <div role="alert" className={cx("mf-banner", "mf-banner--error", className)}>
      <span className="mf-banner__icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v5M12 16h.01" />
        </svg>
      </span>
      <div className="mf-banner__body">
        {title && <span className="mf-banner__title">{title}</span>}
        <span>{message}</span>
        {code && (
          <>
            {" "}
            <Badge variant="red" className="mono">
              {code}
            </Badge>
          </>
        )}
      </div>
      {(onRetry || action || onDismiss) && (
        <div className="mf-banner__actions">
          {onRetry && (
            <Button variant="danger" size="sm" onClick={onRetry}>
              {retryLabel}
            </Button>
          )}
          {action}
          {onDismiss && (
            <IconButton size="sm" aria-label="Dismiss error" onClick={onDismiss}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </IconButton>
          )}
        </div>
      )}
    </div>
  )
}

export type NoticeVariant = "info" | "warn" | "good" | "accent"

export interface NoticeBannerProps {
  variant?: NoticeVariant
  icon?: ReactNode
  title?: ReactNode
  children: ReactNode
  action?: ReactNode
  onDismiss?: () => void
  className?: string
}

export function NoticeBanner({
  variant = "info",
  icon,
  title,
  children,
  action,
  onDismiss,
  className,
}: NoticeBannerProps) {
  return (
    <div role="status" className={cx("mf-banner", `mf-banner--${variant}`, className)}>
      <span className="mf-banner__icon" aria-hidden="true">
        {icon ?? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5M12 8h.01" />
          </svg>
        )}
      </span>
      <div className="mf-banner__body">
        {title && <span className="mf-banner__title">{title}</span>}
        <span>{children}</span>
      </div>
      {(action || onDismiss) && (
        <div className="mf-banner__actions">
          {action}
          {onDismiss && (
            <IconButton size="sm" aria-label="Dismiss notice" onClick={onDismiss}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </IconButton>
          )}
        </div>
      )}
    </div>
  )
}
