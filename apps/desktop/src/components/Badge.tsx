import { SEVERITY_LABELS } from "@meatfirewall/shared"
import type { HTMLAttributes, ReactNode } from "react"
import { cx } from "./cx"

export type SeverityLevel = 0 | 1 | 2 | 3 | 4 | 5

export function getSeverityLabel(severity: SeverityLevel): string {
  return SEVERITY_LABELS[severity] ?? "Moderate"
}

export type BadgeVariant = "neutral" | "amber" | "green" | "blue" | "red"

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant
}

export function Badge({ variant = "neutral", className, children, ...rest }: BadgeProps) {
  return (
    <span className={cx("mf-badge", variant !== "neutral" && `mf-badge--${variant}`, className)} {...rest}>
      {children}
    </span>
  )
}

export type PillVariant = "neutral" | "accent" | "good" | "warn" | "bad" | "info"

export interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: PillVariant
  icon?: ReactNode
}

export function Pill({ variant = "neutral", icon, className, children, ...rest }: PillProps) {
  return (
    <span className={cx("mf-pill", variant !== "neutral" && `mf-pill--${variant}`, className)} {...rest}>
      {icon}
      {children}
    </span>
  )
}

export interface SeverityDotProps extends HTMLAttributes<HTMLSpanElement> {
  severity: SeverityLevel
}

export function SeverityDot({ severity, className, ...rest }: SeverityDotProps) {
  const label = getSeverityLabel(severity)
  return (
    <span
      className={cx("mf-sev-dot", `mf-sev-dot--${severity}`, className)}
      title={severity === 0 ? label : `Severity ${severity} · ${label}`}
      aria-label={severity === 0 ? label : `Severity ${severity} ${label}`}
      {...rest}
    />
  )
}

const SEVERITY_PILL_VARIANT: Record<SeverityLevel, PillVariant> = {
  0: "neutral",
  1: "neutral",
  2: "neutral",
  3: "accent",
  4: "warn",
  5: "bad",
}

export interface SeverityPillProps extends Omit<PillProps, "variant" | "children"> {
  severity: SeverityLevel
  compact?: boolean
}

export function SeverityPill({ severity, compact = false, className, ...rest }: SeverityPillProps) {
  const label = getSeverityLabel(severity)
  const text = severity === 0 ? label : compact ? `${severity} · ${label}` : `Severity ${severity} · ${label}`
  return (
    <Pill variant={SEVERITY_PILL_VARIANT[severity]} className={className} {...rest}>
      <SeverityDot severity={severity} aria-hidden="true" />
      <span>{text}</span>
    </Pill>
  )
}

export interface SessionCountBadgeProps extends HTMLAttributes<HTMLSpanElement> {
  count: number
}

/**
 * Renders the session count diamond indicator (◆N).
 * Per §7.1, ◆N is ALWAYS amber — including ◆0.
 */
export function SessionCountBadge({ count, className, ...rest }: SessionCountBadgeProps) {
  const label = count === 0 ? "No agent session was recorded" : count === 1 ? "1 authoring session" : `${count} authoring sessions`
  return (
    <span
      className={cx("mf-session-count", className)}
      title={label}
      aria-label={label}
      data-amber="true"
      {...rest}
    >
      ◆{count}
    </span>
  )
}

export interface DiffStatsProps extends HTMLAttributes<HTMLSpanElement> {
  additions: number
  deletions: number
  size?: "sm" | "md"
}

export function DiffStats({ additions, deletions, size = "sm", className, ...rest }: DiffStatsProps) {
  return (
    <span
      className={cx("mf-diff-stats", size === "md" && "mf-diff-stats--md", className)}
      aria-label={`${additions} additions, ${deletions} deletions`}
      {...rest}
    >
      <span className="mf-diff-stats__add">+{additions.toLocaleString("en-US")}</span>
      <span className="mf-diff-stats__del">{"\u2212"}{deletions.toLocaleString("en-US")}</span>
    </span>
  )
}

export type StatusKind =
  | "reviewing"
  | "connected"
  | "saved"
  | "external"
  | "stale"
  | "error"
  | "matches"
  | "partial"
  | "diverges"
  | "unexplained"

const STATUS_MAP: Record<StatusKind, { variant: PillVariant; label: string }> = {
  reviewing: { variant: "neutral", label: "Reviewing" },
  connected: { variant: "good", label: "Connected" },
  saved: { variant: "good", label: "Saved" },
  external: { variant: "info", label: "External PR" },
  stale: { variant: "warn", label: "Stale" },
  error: { variant: "bad", label: "Error" },
  matches: { variant: "good", label: "As asked" },
  partial: { variant: "warn", label: "Partly as asked" },
  diverges: { variant: "bad", label: "Not as asked" },
  unexplained: { variant: "warn", label: "Unexplained" },
}

export interface StatusPillProps extends Omit<PillProps, "variant"> {
  status: StatusKind
  label?: string
}

export function StatusPill({ status, label, ...rest }: StatusPillProps) {
  const cfg = STATUS_MAP[status]
  return (
    <Pill variant={cfg.variant} {...rest}>
      {label ?? cfg.label}
    </Pill>
  )
}

export type ChipDotColor = "accent" | "blue" | "green" | "muted"

export interface ChipProps extends HTMLAttributes<HTMLSpanElement> {
  dotColor?: ChipDotColor
  imported?: boolean
}

export function Chip({ dotColor = "accent", imported = false, className, children, ...rest }: ChipProps) {
  return (
    <span className={cx("mf-chip", imported && "mf-chip--imported", className)} {...rest}>
      <span
        className={cx("mf-chip__dot", dotColor !== "accent" && `mf-chip__dot--${dotColor}`)}
        aria-hidden="true"
      />
      <span>{children}</span>
    </span>
  )
}
