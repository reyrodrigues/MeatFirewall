/** 3B's settings shell with 3A's models panel, as the settings route. */
import { useCore } from "../bridge/index.tsx"
import { isSupervised } from "../bridge/status.ts"
import { Button, NoticeBanner } from "../components/index.ts"
import { ModelsSettingsPage } from "../settings/models/index.ts"
import { SettingsShell, type SettingsCapabilities, type SettingsSectionId } from "../settings/index.ts"

const SECTIONS: readonly string[] = ["models", "review", "agents", "account", "privacy", "general"]

/** Nothing in the core or the shell carries these out yet, so the settings screens do not offer them. */
const CAPABILITIES: SettingsCapabilities = {}

const NOT_YET: Partial<Record<SettingsSectionId, string>> = {
  review: "Notifications are not available in this version.",
  account: "Cloud accounts and sync are not available in this version. Nothing is sent to a MeatFirewall service.",
  privacy: "Cloud sync, export, import and deleting cloud data are not available in this version.",
  general: "Launch at login, the menu bar icon and automatic updates are not available in this version.",
}

export interface SettingsScreenProps {
  section: string
  onSection(section: string): void
  onClose(): void
  onResetOnboarding(): void
}

export default function SettingsScreen({ section, onSection, onClose, onResetOnboarding }: SettingsScreenProps) {
  const client = useCore()
  const active = (SECTIONS.includes(section) ? section : "models") as SettingsSectionId
  const notYet = NOT_YET[active]

  return (
    <div className="app-settings">
      <div className="app-settings__bar">
        <Button size="sm" variant="ghost" autoFocus onClick={onClose}>
          ← Back to review
        </Button>
        {notYet && <NoticeBanner variant="info">{notYet}</NoticeBanner>}
      </div>
      <SettingsShell
        activeSection={active}
        onSectionChange={onSection}
        modelsSlot={<ModelsSettingsPage />}
        // The native menu and the window's own handler own ⌘,.
        enableShortcut={false}
        capabilities={CAPABILITIES}
        hostActions={{
          onOpenLogs: () => (isSupervised(client) ? client.openLogs() : undefined),
          onResetOnboarding,
        }}
      />
    </div>
  )
}
