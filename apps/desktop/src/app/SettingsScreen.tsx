/** 3B's settings shell with 3A's models panel, as the settings route. */
import { useRef } from "react"
import { useCore } from "../bridge/index.tsx"
import { isSupervised } from "../bridge/status.ts"
import { Button, NoticeBanner } from "../components/index.ts"
import { ModelsSettingsPage } from "../settings/models/index.ts"
import { SettingsShell, type SettingsSectionId } from "../settings/index.ts"
import { UNAVAILABLE, useHideUnavailable } from "./unavailable.ts"

const SECTIONS: readonly string[] = ["models", "review", "agents", "account", "privacy", "general"]

export interface SettingsScreenProps {
  section: string
  onSection(section: string): void
  onClose(): void
  onResetOnboarding(): void
}

export default function SettingsScreen({ section, onSection, onClose, onResetOnboarding }: SettingsScreenProps) {
  const client = useCore()
  const active = (SECTIONS.includes(section) ? section : "models") as SettingsSectionId
  const root = useRef<HTMLDivElement>(null)
  useHideUnavailable(root, active)
  const unavailable = UNAVAILABLE[active]

  return (
    <div className="app-settings" ref={root}>
      <div className="app-settings__bar">
        <Button size="sm" variant="ghost" autoFocus onClick={onClose}>
          ← Back to review
        </Button>
        {unavailable && <NoticeBanner variant="info">{unavailable.sentence}</NoticeBanner>}
      </div>
      <SettingsShell
        activeSection={active}
        onSectionChange={onSection}
        modelsSlot={<ModelsSettingsPage />}
        // The native menu and the window's own handler own ⌘,.
        enableShortcut={false}
        hostActions={{
          onOpenLogs: () => (isSupervised(client) ? client.openLogs() : undefined),
          onResetOnboarding,
        }}
      />
    </div>
  )
}
