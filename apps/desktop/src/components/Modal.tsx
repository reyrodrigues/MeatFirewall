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

/** Where a person would type. A checkbox is not one: a stray space would flip it. */
const FIELD_SELECTOR = [
  'input:not([disabled]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="file"]):not([type="range"]):not([type="color"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable]:not([contenteditable="false"])',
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
  const insideRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  // Read while rendering: an autoFocus field takes focus before any effect can look.
  if (open && !wasOpenRef.current) {
    previousFocusRef.current = typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null
    insideRef.current = null
  }
  wasOpenRef.current = open
  const onCloseRef = useRef(onClose)
  const closeOnEscapeRef = useRef(closeOnEscape)
  onCloseRef.current = onClose
  closeOnEscapeRef.current = closeOnEscape

  useEffect(() => {
    if (!open) return

    const card = cardRef.current
    if (card) {
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== card && card.contains(active)) {
        insideRef.current = active
      } else {
        // The remembered one covers StrictMode, which runs this twice and moves focus between.
        const target =
          (insideRef.current?.isConnected ? insideRef.current : null) ??
          card.querySelector<HTMLElement>(FIELD_SELECTOR) ??
          card.querySelector<HTMLElement>(`:is(${FOCUSABLE_SELECTOR}):not([data-mf-close])`) ??
          card.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
          card
        target.focus()
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      // Escape that an input method or something nearer already used is not for the dialog.
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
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

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
      previousFocusRef.current?.focus()
    }
  }, [open])

  if (!open) return null

  const dialog = (
    <div
      className="mf-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        // Focus stays where it was, so typing goes on.
        e.preventDefault()
        // A stray press must not throw away what was typed.
        if (closeOnBackdrop && !cardRef.current?.querySelector(FIELD_SELECTOR)) onClose()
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
                <IconButton aria-label="Close dialog" data-mf-close="" onClick={onClose}>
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
