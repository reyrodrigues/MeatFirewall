/** 3B's settings shell with 3A's models panel, as the settings route. */
import { useCore } from "../bridge/index.tsx"
import { isSupervised } from "../bridge/status.ts"
import { Button } from "../components/index.ts"
import { ModelsSettingsPage } from "../settings/models/index.ts"
import { SettingsShell, type SettingsSectionId } from "../settings/index.ts"
import type { Updates } from "./updates.ts"

const SECTIONS: readonly string[] = ["models", "review", "agents", "account", "privacy", "general"]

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

  return (
    <div className="app-settings">
      <div className="app-settings__bar">
        <Button size="sm" variant="ghost" autoFocus onClick={onClose}>
          ← Back to review
        </Button>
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
            return ready ? `Version ${ready} is downloaded. Press “Restart to update” to install it.` : `Version ${current} is the newest.`
          },
          update: updates.ready
            ? { version: updates.ready, installing: updates.installing, error: updates.error, install: updates.install }
            : undefined,
          onResetOnboarding,
        }}
      />
    </div>
  )
}
