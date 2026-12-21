import { useCallback, useState } from "react"
import { useEvent, useQuery } from "../bridge/index.tsx"
import { Badge, Button, Kbd, Pill, Popover, type PillVariant } from "../components/index.ts"
import type { CoreStatusInfo } from "./types.ts"

export type MenuCommandId = "open-review" | "add-pr" | "open-settings" | "quit"

export interface MenuCommandDescriptor {
  id: MenuCommandId
  label: string
  shortcut: string
  danger?: boolean
}

/**
 * Canonical menu & tray command descriptors.
 * Note: MenuTray does NOT attach a window-level ⌘N keydown listener, so WP 2A's LeftPane
 * and Tauri native menu accelerators never double-fire. INT binds Tauri menu/tray events
 * to `createMenuCommandRegistry(handlers)`.
 */
export const MENU_COMMANDS: ReadonlyArray<MenuCommandDescriptor> = [
  { id: "open-review", label: "Open review", shortcut: "⌘⇧M" },
  { id: "add-pr", label: "Add PR", shortcut: "⌘N" },
  { id: "open-settings", label: "Settings", shortcut: "⌘," },
  { id: "quit", label: "Quit MeatFirewall", shortcut: "⌘Q", danger: true },
]

export type MenuCommandHandlers = Partial<Record<MenuCommandId, () => void>>

export interface MenuCommandRegistry {
  commands: ReadonlyArray<MenuCommandDescriptor>
  dispatch(id: MenuCommandId): boolean
  isAvailable(id: MenuCommandId): boolean
}

export function createMenuCommandRegistry(handlers: MenuCommandHandlers): MenuCommandRegistry {
  return {
    commands: MENU_COMMANDS,
    dispatch(id: MenuCommandId) {
      const fn = handlers[id]
      if (!fn) return false
      fn()
      return true
    },
    isAvailable(id: MenuCommandId) {
      return typeof handlers[id] === "function"
    },
  }
}

function mapCoreStatus(status?: CoreStatusInfo): { variant: PillVariant; label: string } {
  switch (status?.state) {
    case "starting":
      return { variant: "warn", label: "Core starting…" }
    case "stopped":
      return { variant: "neutral", label: "Core stopped" }
    case "error":
      return { variant: "bad", label: status.message ? `Error: ${status.message}` : "Core error" }
    case "running":
    default:
      return { variant: "good", label: "Core running" }
  }
}

export interface MenuTrayProps {
  /** Command handlers wired by INT (or Tauri menu/tray event bridge). */
  handlers: MenuCommandHandlers
  /** Optional core supervisor status. Defaults to running when core.hello succeeds. */
  coreStatus?: CoreStatusInfo
  /** Render the tray menu directly without a popover trigger (e.g. inside a dedicated tray window). */
  embedded?: boolean
  /** Controlled open state when not embedded. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  className?: string
}

export function MenuTray({
  handlers,
  coreStatus,
  embedded = false,
  open,
  onOpenChange,
  className,
}: MenuTrayProps) {
  const prsQuery = useQuery("prs.list", {})
  const helloQuery = useQuery("core.hello", {})
  const [recentCaptures, setRecentCaptures] = useState(0)

  useEvent("prs.changed", () => {
    void prsQuery.refetch()
  })

  useEvent("capture.received", () => {
    setRecentCaptures((n) => n + 1)
    void prsQuery.refetch()
  })

  const registry = createMenuCommandRegistry(handlers)
  const prCount = prsQuery.data?.prs.length ?? 0

  const effectiveCoreStatus: CoreStatusInfo = coreStatus ?? (
    helloQuery.error
      ? { state: "error", message: helloQuery.error.message }
      : helloQuery.loading
        ? { state: "starting" }
        : { state: "running", version: helloQuery.data?.version, home: helloQuery.data?.home }
  )

  const statusPill = mapCoreStatus(effectiveCoreStatus)

  const runCommand = useCallback(
    (id: MenuCommandId, close?: () => void) => {
      if (id === "open-review") {
        setRecentCaptures(0)
      }
      registry.dispatch(id)
      close?.()
    },
    [registry],
  )

  const renderPanel = (close?: () => void) => (
    <div className="mf-tray-panel" role="menu" aria-label="MeatFirewall menu">
      <div className="mf-tray-header">
        <span className="mf-tray-header__title">MeatFirewall</span>
        <div className="settings-item-card__actions">
          <Badge variant={prCount > 0 ? "amber" : "neutral"}>
            {prCount} {prCount === 1 ? "PR" : "PRs"}
          </Badge>
          {recentCaptures > 0 && (
            <Badge variant="green" aria-label={`${recentCaptures} new captures`}>
              +{recentCaptures} new
            </Badge>
          )}
        </div>
      </div>

      <div className="mf-tray-status">
        <Pill variant={statusPill.variant}>{statusPill.label}</Pill>
        {effectiveCoreStatus.version && <span className="v">v{effectiveCoreStatus.version}</span>}
      </div>

      <div className="mf-tray-commands">
        {registry.commands.map((cmd, idx) => (
          <div key={cmd.id}>
            {idx === registry.commands.length - 1 && <div className="mf-tray-divider" />}
            <button
              type="button"
              role="menuitem"
              disabled={!registry.isAvailable(cmd.id)}
              className={`mf-tray-cmd${cmd.danger ? " mf-tray-cmd--danger" : ""}`}
              onClick={() => runCommand(cmd.id, close)}
            >
              <span>{cmd.label}</span>
              <Kbd keys={cmd.shortcut} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )

  if (embedded) {
    return <div className={className}>{renderPanel()}</div>
  }

  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      align="end"
      aria-label="MeatFirewall tray menu"
      className={className}
      trigger={({ toggle, "aria-expanded": expanded, "aria-controls": controls, "aria-haspopup": haspopup }) => (
        <Button
          variant="secondary"
          size="sm"
          className="mf-tray-trigger"
          aria-label="MeatFirewall menu"
          aria-expanded={expanded}
          aria-controls={controls}
          aria-haspopup={haspopup}
          onClick={toggle}
        >
          <span>MeatFirewall</span>
          <Badge variant={recentCaptures > 0 ? "green" : prCount > 0 ? "amber" : "neutral"}>
            {recentCaptures > 0 ? `+${recentCaptures}` : prCount}
          </Badge>
        </Button>
      )}
    >
      {({ close }) => renderPanel(close)}
    </Popover>
  )
}
