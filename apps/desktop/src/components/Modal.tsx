import { useEffect, useId, useRef, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cx } from "./cx"
import { IconButton } from "./Button"

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(",")

export interface ModalProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  description?: ReactNode
  eyebrow?: ReactNode
  size?: "md" | "wide"
  closeOnEscape?: boolean
  closeOnBackdrop?: boolean
  showCloseButton?: boolean
  footer?: ReactNode
  children: ReactNode
  className?: string
}

export function Modal({
  open,
  onClose,
  title,
  description,
  eyebrow,
  size = "md",
  closeOnEscape = true,
  closeOnBackdrop = true,
  showCloseButton = true,
  footer,
  children,
  className,
}: ModalProps) {
  const titleId = useId()
  const descId = useId()
  const cardRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  const closeOnEscapeRef = useRef(closeOnEscape)
  onCloseRef.current = onClose
  closeOnEscapeRef.current = closeOnEscape

  useEffect(() => {
    if (!open) return

    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null

    const card = cardRef.current
    if (card) {
      const focusables = card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      const first = focusables[0] ?? card
      first.focus()
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && closeOnEscapeRef.current) {
        e.preventDefault()
        onCloseRef.current()
        return
      }
      if (e.key === "Tab" && cardRef.current) {
        const focusables = Array.from(cardRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        if (focusables.length === 0) {
          e.preventDefault()
          cardRef.current.focus()
          return
        }
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    return () => {
      document.removeEventListener("keydown", handleKeyDown)
      previousFocusRef.current?.focus()
    }
  }, [open])

  if (!open) return null

  const dialog = (
    <div
      className="mf-modal-backdrop"
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        className={cx("mf-card", size === "wide" && "mf-card--wide", className)}
      >
        <div className="mf-card__head">
          {(eyebrow || showCloseButton) && (
            <div className="mf-card__head-row">
              {eyebrow ? <div className="mf-card__eyebrow">{eyebrow}</div> : <span />}
              {showCloseButton && (
                <IconButton aria-label="Close dialog" onClick={onClose}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M18 6 6 18M6 6l12 12" />
                  </svg>
                </IconButton>
              )}
            </div>
          )}
          <h2 id={titleId} className="mf-card__title">
            {title}
          </h2>
          {description && (
            <p id={descId} className="mf-card__desc">
              {description}
            </p>
          )}
        </div>

        <div className="mf-card__body">{children}</div>

        {footer && <div className="mf-card__foot">{footer}</div>}
      </div>
    </div>
  )

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog
}

export { Modal as Dialog }
export type { ModalProps as DialogProps }
