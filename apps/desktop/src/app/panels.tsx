/** The side panels: how wide they are and whether they show. Remembered on this computer. */
import { useCallback, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react"

export type Side = "files" | "brief"
interface Panel {
  width?: number
  hidden?: boolean
}
type Panels = Record<Side, Panel>

const KEY = "mf.panels"
/** The window's share is limited in app.css, where it can follow the window. */
const MIN = 220
const MAX = 900
const STEP = 16
const LABELS: Record<Side, string> = { files: "Width of the file list", brief: "Width of the brief" }

function read(): Panels {
  const panel = (value: unknown): Panel => {
    const { width, hidden } = (value && typeof value === "object" ? value : {}) as Panel
    return { width: typeof width === "number" && width >= MIN && width <= MAX ? width : undefined, hidden: hidden === true }
  }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Panels> | null
    return { files: panel(saved?.files), brief: panel(saved?.brief) }
  } catch {
    return { files: {}, brief: {} }
  }
}

export function usePanels() {
  const [panels, setPanels] = useState(read)
  const change = useCallback((side: Side, patch: Panel) => {
    setPanels((before) => {
      const next = { ...before, [side]: { ...before[side], ...patch } }
      localStorage.setItem(KEY, JSON.stringify(next))
      return next
    })
  }, [])
  const style = {
    ...(panels.files.width && { "--left-user": `${panels.files.width}px` }),
    ...(panels.brief.width && { "--right-user": `${panels.brief.width}px` }),
  } as CSSProperties
  return { panels, change, style }
}

/** The edge between a panel and the diff. Drag it, or move it with the arrow keys; a double click puts it back. */
export function PanelEdge({
  side,
  box,
  onWidth,
}: {
  side: Side
  box: RefObject<HTMLElement | null>
  onWidth(width: number | undefined): void
}) {
  const panel = () => box.current?.querySelector<HTMLElement>(side === "files" ? ".review-left" : ".review-right")
  const set = (width: number) => onWidth(Math.round(Math.min(MAX, Math.max(MIN, width))))
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const edges = box.current!.getBoundingClientRect()
    set(side === "files" ? e.clientX - edges.left : edges.right - e.clientX)
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
    e.preventDefault()
    const wider = (e.key === "ArrowRight") === (side === "files")
    set((panel()?.offsetWidth ?? 300) + (wider ? STEP : -STEP))
  }
  return (
    <div
      className="app-edge"
      data-side={side}
      role="separator"
      aria-orientation="vertical"
      aria-label={LABELS[side]}
      tabIndex={0}
      title="Drag to resize. Double-click for the normal width."
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={onPointerMove}
      onDoubleClick={() => onWidth(undefined)}
      onKeyDown={onKeyDown}
    />
  )
}
