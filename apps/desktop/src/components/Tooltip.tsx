import { useId, useState, type ReactNode } from "react"
import { keyLabel } from "../platform.ts"
import { cx } from "./cx"

export interface KbdProps {
  keys: string | ReadonlyArray<string>
  className?: string
}

export function Kbd({ keys, className }: KbdProps) {
  const parts = Array.isArray(keys) ? keys : [keys]
  return (
    <span className={cx("mf-kbd-group", className)} style={{ display: "inline-flex", gap: 3 }}>
      {parts.map((key, idx) => (
        <kbd key={`${key}-${idx}`} className="mf-kbd">
          {keyLabel(key)}
        </kbd>
      ))}
    </span>
  )
}

export interface TooltipProps {
  content: ReactNode
  shortcut?: string | ReadonlyArray<string>
  placement?: "top" | "bottom"
  children: ReactNode
  className?: string
}

export function Tooltip({ content, shortcut, placement = "top", children, className }: TooltipProps) {
  const [open, setOpen] = useState(false)
  const tooltipId = useId()

  return (
    <span
      className={cx("mf-tooltip-wrap", className)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false)
      }}
      aria-describedby={open ? tooltipId : undefined}
    >
      {children}
      {open && (
        <span
          id={tooltipId}
          role="tooltip"
          className={cx("mf-tooltip", `mf-tooltip--${placement}`)}
        >
          <span>{content}</span>
          {shortcut && <Kbd keys={shortcut} />}
        </span>
      )}
    </span>
  )
}
