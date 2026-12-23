import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { cx } from "./cx"

/** Tall enough for most comments whole. */
const LIMIT = 220
/** Nothing is folded for the sake of a line or two. */
const SLACK = 60

/** Folds what is long, however long it gets, down to its start. */
export function Clamp({ what, children }: { /** For the button's name: "comment". */ what: string; children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = inner.current!
    const measure = () => setLong(el.offsetHeight > LIMIT + SLACK)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const folded = long && !open
  return (
    <div ref={outer} className="mf-clamp">
      <div
        className={cx("mf-clamp__box", folded && "is-folded")}
        style={folded ? { maxHeight: LIMIT } : undefined}
        // The keyboard must not go to a link nobody can see.
        onFocus={(e) => {
          if (folded && e.target.getBoundingClientRect().bottom > e.currentTarget.getBoundingClientRect().top + LIMIT) setOpen(true)
        }}
      >
        <div ref={inner}>{children}</div>
      </div>
      {long && (
        <button
          type="button"
          className="mf-clamp__toggle"
          aria-expanded={open}
          aria-label={open ? `Show less of this ${what}` : `Show all of this ${what}`}
          onClick={() => {
            setOpen(!open)
            // Its start may be far above by now.
            if (open) requestAnimationFrame(() => outer.current?.scrollIntoView?.({ block: "nearest" }))
          }}
        >
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  )
}
