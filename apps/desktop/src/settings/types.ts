import type { ReactNode } from "react"

export type SettingsSectionId = "models" | "review" | "agents" | "account" | "privacy" | "general"

export interface FailedInboxItem {
  id: string
  filename: string
  agent?: "claude-code" | "opencode" | "antigravity" | string
  failedAt?: number
  reason: string
}

export interface StorageBreakdown {
  totalBytes: number
  appDbBytes: number
  cacheBytes: number
  logsBytes: number
  legacyBytes?: number
}

export interface CoreStatusInfo {
  state: "running" | "starting" | "stopped" | "error"
  version?: string
  home?: string
  message?: string
}

/**
 * Host actions not yet defined in packages/shared/src/rpc.ts.
 * INT wires these to Tauri commands or future RPC methods.
 */
export interface SettingsHostActions {
  onClearCaches?: () => Promise<{ freedBytes?: number } | void> | void
  onExportData?: () => Promise<void> | void
  onImportData?: () => Promise<void> | void
  onOpenDataFolder?: (path: string) => Promise<void> | void
  onOpenLogs?: (path: string) => Promise<void> | void
  /** Returns what it found, in a sentence. */
  onCheckForUpdates?: () => Promise<string>
  /** Set once a newer version is downloaded: what a restart would install. */
  update?: { version: string; installing: boolean; error: string | null; install(): Promise<void> }
  onResetOnboarding?: () => Promise<void> | void
  onRetryFailedInbox?: (id: string) => Promise<void> | void
  onDismissFailedInbox?: (id: string) => Promise<void> | void
}

/**
 * What the integrator has made work. A control whose flag is not set is not shown, so nothing
 * looks as if it does something when it does not. The default is none.
 */
export interface SettingsCapabilities {
  launchAtLogin?: boolean
  menuBar?: boolean
  /** Also shows "Check now" when `hostActions.onCheckForUpdates` is given. */
  autoUpdate?: boolean
  captureNotifications?: boolean
  briefNotifications?: boolean
  /** Needs `hostActions.onExportData`. */
  exportData?: boolean
  /** Needs `hostActions.onImportData`. */
  importData?: boolean
}

export interface SettingsShellProps {
  /** Which controls work in this build. Defaults to none. */
  capabilities?: SettingsCapabilities
  /** Controlled active section. */
  activeSection?: SettingsSectionId
  /** Uncontrolled initial section. Defaults to "models" when modelsSlot is provided, else "review". */
  defaultSection?: SettingsSectionId
  onSectionChange?: (section: SettingsSectionId) => void
  /** Slot for WP 3A Models settings panel. */
  modelsSlot?: ReactNode
  /** Optional failed inbox items from <home>/inbox/failed/. */
  failedInboxItems?: ReadonlyArray<FailedInboxItem>
  /** Optional storage sizes breakdown for Data & Privacy. */
  storage?: StorageBreakdown | null
  /** Optional host/Tauri callbacks for actions not yet in rpc.ts. */
  hostActions?: SettingsHostActions
  /** App version label shown in sidebar footer (defaults to core.hello version or "1.0.0"). */
  appVersion?: string
  /** Called when the user presses ⌘, (or Ctrl+,) if shortcut handling is enabled. */
  onShortcutOpen?: () => void
  /** Enable window-level ⌘, listener. Set false if Tauri native menu handles ⌘,. Defaults to true. */
  enableShortcut?: boolean
  className?: string
}
