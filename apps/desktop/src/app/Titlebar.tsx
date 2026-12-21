import type { PRView } from "@meatfirewall/shared"
import { useEffect, useState, type ReactNode } from "react"
import { useEvent } from "../bridge/index.tsx"
import { IconButton, Pill } from "../components/index.ts"

export function Titlebar({ view, reconnecting, playing, model, onOpenSettings }: { view: PRView | undefined; reconnecting: boolean; playing: boolean; model: ReactNode; onOpenSettings(): void }) {
  return (
    <header className="titlebar">
      <div className="brand">
        <span className="logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c1 4-1 5-3 7S5 13 5 16a7 7 0 0 0 14 0c0-3-2-5-4-7-1 1-2 1-2 1 1-2 1-5-1-8Z" /></svg>
        </span>
        MeatFirewall
      </div>
      {view && <div className="title">{view.pr.repo} #{view.pr.number} — {view.details?.title}</div>}
      <div className="titlebar-right">
        <span role="status" className="app-status">
          {reconnecting ? <Pill variant="warn">Reconnecting…</Pill> : view?.stale ? <Pill variant="warn">Offline · cached</Pill> : view ? <Pill>{playing ? "Autopilot" : "Reviewing"}</Pill> : null}
        </span>
        {model}
        <IconButton aria-label="Settings" title="Settings (⌘,)" onClick={onOpenSettings}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M12 2v3M12 19v3M4.9 4.9 7 7M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1" />
          </svg>
        </IconButton>
      </div>
    </header>
  )
}

/** The core's `toast` events. */
export function Toasts() {
  const [toast, setToast] = useState<{ title: string; description?: string; kind: string } | null>(null)
  useEvent("toast", setToast)
  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(null), 5000)
    return () => clearTimeout(id)
  }, [toast])
  return (
    <div className="app-toasts" role="status" aria-live="polite">
      {toast && (
        <div className="app-toast" data-kind={toast.kind}>
          <b>{toast.title}</b>
          {toast.description && <span>{toast.description}</span>}
        </div>
      )}
    </div>
  )
}
