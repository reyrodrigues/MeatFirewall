import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { cx } from "./cx"

export interface PopoverProps {
  trigger: (props: {
    open: boolean
    toggle: () => void
    "aria-expanded": boolean
    "aria-controls": string
    "aria-haspopup": "dialog"
  }) => ReactNode
  children: ReactNode | ((helpers: { close: () => void }) => ReactNode)
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  placement?: "bottom" | "top"
  align?: "start" | "end"
  "aria-label"?: string
  className?: string
  panelClassName?: string
}

export function Popover({
  trigger,
  children,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  placement = "bottom",
  align = "start",
  "aria-label": ariaLabel,
  className,
  panelClassName,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
  const open = controlledOpen ?? uncontrolledOpen
  const onOpenChangeRef = useRef(onOpenChange)
  const isControlledRef = useRef(controlledOpen !== undefined)
  onOpenChangeRef.current = onOpenChange
  isControlledRef.current = controlledOpen !== undefined

  const setOpen = (next: boolean) => {
    if (!isControlledRef.current) setUncontrolledOpen(next)
    onOpenChangeRef.current?.(next)
  }

  const panelId = useId()
  const anchorRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return

    const handlePointerDown = (e: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      // Marks it as used, so a dialog around this stays open.
      e.preventDefault()
      const anchor = anchorRef.current
      // Focus would be lost with the panel: hand it back to the trigger.
      if (anchor?.querySelector(`#${CSS.escape(panelId)}`)?.contains(document.activeElement)) {
        anchor.querySelector<HTMLElement>("button")?.focus()
      }
      setOpen(false)
    }

    document.addEventListener("mousedown", handlePointerDown)
    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("mousedown", handlePointerDown)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [open, panelId])

  return (
    <div ref={anchorRef} className={cx("mf-popover-anchor", className)}>
      {trigger({
        open,
        toggle: () => setOpen(!open),
        "aria-expanded": open,
        "aria-controls": panelId,
        "aria-haspopup": "dialog",
      })}
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label={ariaLabel}
          className={cx("mf-popover", `mf-popover--${placement}`, `mf-popover--${align}`, panelClassName)}
        >
          {typeof children === "function" ? children({ close: () => setOpen(false) }) : children}
        </div>
      )}
    </div>
  )
}
