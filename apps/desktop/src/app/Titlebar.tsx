import type { PRView } from "@meatfirewall/shared"
import { memo, useEffect, useRef, useState, type ReactNode } from "react"
import { useEvent } from "../bridge/index.tsx"
import { Button, IconButton, Logo, Pill, useFlares } from "../components/index.ts"
import { computeSubmitReadiness } from "../review/submit/index.ts"
import { keyLabel } from "../platform.ts"
import type { Side } from "./panels.tsx"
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

export interface TitlebarProps {
  view: PRView | undefined
  reconnecting: boolean
  model: ReactNode
  onSearch(): void
  onOpenSettings(): void
  onKeys(): void
  updates: Updates
  /** The list of pull requests is on screen. Undefined when there is none to show. */
  home?: boolean
  onHome(): void
  onDescription(): void
  /** Which side panels show. Undefined while there is no review on screen. */
  panels?: Record<Side, boolean>
  onTogglePanel(side: Side): void
  /** Where Back leads. Undefined when there is nowhere to go back to. */
  backTo?: string
  onBack(): void
}

function PanelToggle({ side, shown, onToggle }: { side: Side; shown: boolean; onToggle(side: Side): void }) {
  const what = side === "files" ? "file list" : "brief"
  const label = `${shown ? "Hide" : "Show"} the ${what}`
  return (
    <IconButton
      className="app-toggle"
      data-side={side}
      aria-label={label}
      title={`${label} (${keyLabel(side === "files" ? "⌘B" : "⇧⌘B")})`}
      onClick={() => onToggle(side)}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        {side === "files" ? <path d="M9 4v16" /> : <path d="M15 4v16" />}
        {shown && (
          <rect x={side === "files" ? 3 : 15} y="4" width="6" height="16" rx="1.5" fill="currentColor" stroke="none" opacity=".55" />
        )}
      </svg>
    </IconButton>
  )
}

export const Titlebar = memo(function Titlebar({
  view,
  reconnecting,
  model,
  onSearch,
  onOpenSettings,
  onKeys,
  updates,
  home,
  onHome,
  onDescription,
  panels,
  onTogglePanel,
  backTo,
  onBack,
}: TitlebarProps) {
  const flare = useFinished(view) + useFlares()
  return (
    <header className="titlebar">
      <div className="brand">
        <button
          type="button"
          className="app-brand"
          aria-label="Your pull requests"
          aria-pressed={home}
          disabled={home === undefined}
          title={home === undefined ? undefined : "Your pull requests"}
          onClick={onHome}
        >
          <Logo flare={flare} />
          MeatFirewall
        </button>
        {panels && <PanelToggle side="files" shown={panels.files} onToggle={onTogglePanel} />}
        {panels && backTo && (
          <Button
            size="sm"
            variant="ghost"
            className="app-back"
            aria-label={`Back to ${backTo}`}
            title={`Back to ${backTo} (${keyLabel("⌘[")})`}
            onClick={onBack}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M19 12H5M11 6l-6 6 6 6" />
            </svg>
            Back
          </Button>
        )}
      </div>
      {view && !home && (
        <button type="button" className="title" title="Read the description" disabled={!view.details} onClick={onDescription}>
          {view.pr.repo} #{view.pr.number} — {view.details?.title}
        </button>
      )}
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
        <IconButton aria-label="Keyboard shortcuts" title="Keyboard shortcuts" onClick={onKeys}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="2.5" y="6" width="19" height="12.5" rx="2.5" />
            <path d="M6.5 10h.01M10.2 10h.01M13.8 10h.01M17.5 10h.01M8 14.5h8" />
          </svg>
        </IconButton>
        {panels && <PanelToggle side="brief" shown={panels.brief} onToggle={onTogglePanel} />}
        <IconButton aria-label="Settings" title={`Settings (${keyLabel("⌘,")})`} onClick={onOpenSettings}>
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
          </svg>
        </IconButton>
      </div>
    </header>
  )
})

export interface Toast {
  title: string
  description?: string
  kind: string
  action?: { label: string; run(): void }
}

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
