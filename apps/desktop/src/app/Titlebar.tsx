import type { PRView } from "@meatfirewall/shared"
import { memo, useEffect, useRef, useState, type ReactNode } from "react"
import { useEvent } from "../bridge/index.tsx"
import { Button, IconButton, Logo, Pill } from "../components/index.ts"
import { computeSubmitReadiness } from "../review/submit/index.ts"
import { keyLabel } from "../platform.ts"
import type { Updates } from "./updates.ts"

/** Goes up by one when the last open file of the PR on screen gets its verdict. */
function useFinished(view: PRView | undefined): number {
  const [times, setTimes] = useState(0)
  const last = useRef<{ prId: string; ready: boolean } | null>(null)
  useEffect(() => {
    if (!view) return
    const { ready, required } = computeSubmitReadiness(view.files)
    const before = last.current
    last.current = { prId: view.pr.id, ready }
    if (ready && required.length > 0 && before?.prId === view.pr.id && !before.ready) setTimes((n) => n + 1)
  }, [view])
  return times
}

export const Titlebar = memo(function Titlebar({ view, reconnecting, model, onSearch, onOpenSettings, updates }: { view: PRView | undefined; reconnecting: boolean; model: ReactNode; onSearch(): void; onOpenSettings(): void; updates: Updates }) {
  const flare = useFinished(view)
  return (
    <header className="titlebar">
      <div className="brand">
        <Logo flare={flare} />
        MeatFirewall
      </div>
      {view && <div className="title">{view.pr.repo} #{view.pr.number} — {view.details?.title}</div>}
      <div className="titlebar-right">
        <span role="status" className="app-status">
          {reconnecting ? <Pill variant="warn">Reconnecting…</Pill> : view?.stale ? <Pill variant="warn">Offline, saved copy</Pill> : null}
        </span>
        {updates.ready && (
          <Button
            size="sm"
            className="app-update"
            loading={updates.installing}
            title={updates.error ?? `Version ${updates.ready} is downloaded. MeatFirewall closes and opens again; your reviews stay as they are.`}
            onClick={() => void updates.install()}
          >
            {updates.error ? "Update failed. Try again" : "Restart to update"}
          </Button>
        )}
        {model}
        <IconButton aria-label="Search" title={`Search (${keyLabel("⌘K")})`} onClick={onSearch}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m16 16 4.5 4.5" />
          </svg>
        </IconButton>
        <IconButton aria-label="Settings" title={`Settings (${keyLabel("⌘,")})`} onClick={onOpenSettings}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M12 2v3M12 19v3M4.9 4.9 7 7M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1" />
          </svg>
        </IconButton>
      </div>
    </header>
  )
})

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
