import type { PRView } from "@meatfirewall/shared"
import { memo, useEffect, useRef, useState, type ReactNode } from "react"
import { useEvent } from "../bridge/index.tsx"
import { Button, IconButton, Logo, Pill, useFlares } from "../components/index.ts"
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
  const flare = useFinished(view) + useFlares()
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
            title={updates.error ?? `Version ${updates.ready} is ready. Your reviews stay as they are.`}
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
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          </svg>
        </IconButton>
      </div>
    </header>
  )
})

export interface Toast { title: string; description?: string; kind: string; action?: { label: string; run(): void } }

/** The core's `toast` events, and what the window itself has to say. */
export function Toasts({ notice = null }: { notice?: Toast | null }) {
  const [toast, setToast] = useState<Toast | null>(null)
  useEvent("toast", setToast)
  useEffect(() => {
    if (notice) setToast(notice)
  }, [notice])
  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(null), toast.action ? 8000 : 5000)
    return () => clearTimeout(id)
  }, [toast])
  return (
    <div className="app-toasts" role="status" aria-live="polite">
      {toast && (
        <div className="app-toast" data-kind={toast.kind}>
          <b>{toast.title}</b>
          {toast.description && <span>{toast.description}</span>}
          {toast.action && (
            <Button size="sm" onClick={() => (setToast(null), toast.action!.run())}>
              {toast.action.label}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
