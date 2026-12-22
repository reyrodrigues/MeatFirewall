/** 3B's settings shell with 3A's models panel, as the settings route. */
import { useCore } from "../bridge/index.tsx"
import { isSupervised } from "../bridge/status.ts"
import { Button, NoticeBanner } from "../components/index.ts"
import { ModelsSettingsPage } from "../settings/models/index.ts"
import { SettingsShell, type SettingsSectionId } from "../settings/index.ts"
import type { Updates } from "./updates.ts"

const SECTIONS: readonly string[] = ["models", "review", "agents", "account", "privacy", "general"]

/** Nothing in the core or the shell carries these out yet, so the settings screens do not offer them. */
const NOT_YET: Partial<Record<SettingsSectionId, string>> = {
  review: "Notifications are not available in this version.",
  account: "Cloud accounts and sync are not available in this version. Nothing is sent to a MeatFirewall service.",
  privacy: "Cloud sync, export, import and deleting cloud data are not available in this version.",
  general: "Launch at login and the menu bar icon are not available in this version.",
}

export interface SettingsScreenProps {
  section: string
  updates: Updates
  onSection(section: string): void
  onClose(): void
  onResetOnboarding(): void
}

export default function SettingsScreen({ section, updates, onSection, onClose, onResetOnboarding }: SettingsScreenProps) {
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
        capabilities={{ autoUpdate: updates.supported }}
        hostActions={{
          onOpenLogs: () => (isSupervised(client) ? client.openLogs() : undefined),
          onCheckForUpdates: async () => {
            const { ready, current } = await updates.check()
            return ready ? `Version ${ready} is downloaded. Go back to the review and press “Restart to update”.` : `Version ${current} is the newest.`
          },
          onResetOnboarding,
        }}
      />
    </div>
  )
}
