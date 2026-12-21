import { forwardRef, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react"
import { cx } from "./cx"

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger" | "approve"
export type ButtonSize = "sm" | "md" | "lg"

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  block?: boolean
  loading?: boolean
  leftIcon?: ReactNode
  rightIcon?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "secondary",
    size = "md",
    block = false,
    loading = false,
    leftIcon,
    rightIcon,
    type = "button",
    disabled,
    className,
    children,
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "mf-btn",
        variant !== "secondary" && `mf-btn--${variant}`,
        size !== "md" && `mf-btn--${size}`,
        block && "mf-btn--block",
        className,
      )}
      {...rest}
    >
      {leftIcon}
      {children}
      {rightIcon}
    </button>
  )
})

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  "aria-label": string
  size?: "sm" | "md"
  subtle?: boolean
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { size = "md", subtle = false, type = "button", className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx(
        "mf-icon-btn",
        size === "sm" && "mf-icon-btn--sm",
        subtle && "mf-icon-btn--subtle",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  )
})

export interface SplitButtonProps {
  label: ReactNode
  onPrimaryClick: () => void
  onMenuClick: () => void
  menuLabel?: string
  menuOpen?: boolean
  variant?: ButtonVariant
  size?: ButtonSize
  disabled?: boolean
  leftIcon?: ReactNode
  className?: string
}

export function SplitButton({
  label,
  onPrimaryClick,
  onMenuClick,
  menuLabel = "More options",
  menuOpen,
  variant = "secondary",
  size = "md",
  disabled = false,
  leftIcon,
  className,
}: SplitButtonProps) {
  return (
    <div className={cx("mf-split-btn", className)} role="group">
      <Button variant={variant} size={size} disabled={disabled} leftIcon={leftIcon} onClick={onPrimaryClick}>
        {label}
      </Button>
      <Button
        variant={variant}
        size={size}
        disabled={disabled}
        aria-label={menuLabel}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={onMenuClick}
      >
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </Button>
    </div>
  )
}

export interface SegmentedOption<T extends string = string> {
  value: T
  label: string
  disabled?: boolean
}

export interface SegmentedControlProps<T extends string = string> {
  options: ReadonlyArray<SegmentedOption<T>>
  value: T
  onChange: (value: T) => void
  "aria-label": string
  className?: string
  disabled?: boolean
}

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  "aria-label": ariaLabel,
  className,
  disabled = false,
}: SegmentedControlProps<T>) {
  const enabledOptions = options.filter((o) => !o.disabled && !disabled)

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentValue: T) => {
    if (enabledOptions.length === 0) return
    const idx = enabledOptions.findIndex((o) => o.value === currentValue)
    if (idx === -1) return

    let nextIdx = -1
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIdx = (idx + 1) % enabledOptions.length
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIdx = (idx - 1 + enabledOptions.length) % enabledOptions.length
    } else if (e.key === "Home") {
      nextIdx = 0
    } else if (e.key === "End") {
      nextIdx = enabledOptions.length - 1
    }

    if (nextIdx !== -1) {
      e.preventDefault()
      const next = enabledOptions[nextIdx]
      if (next) {
        onChange(next.value)
        const group = e.currentTarget.closest('[role="radiogroup"]')
        const target = group?.querySelector<HTMLButtonElement>(`button[data-value="${CSS.escape(next.value)}"]`)
        target?.focus()
      }
    }
  }

  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cx("mf-seg", className)}>
      {options.map((opt) => {
        const active = opt.value === value
        const isDisabled = disabled || Boolean(opt.disabled)
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            data-value={opt.value}
            disabled={isDisabled}
            className={cx("mf-seg-item", active && "is-active")}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, opt.value)}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}
