import type { ModelRef } from "@meatfirewall/shared"

export interface SettingsScreenProps {
  section: string
  model: ModelRef | null
  onClose(): void
}

export interface OnboardingScreenProps {
  onOpenModels(): void
  /** Review without briefs or chat for now. Asked again at the next launch. */
  onSkip(): void
}
