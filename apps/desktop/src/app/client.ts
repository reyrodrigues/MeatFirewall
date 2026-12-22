/** Which core the app talks to, and which voice source it uses. */
import type { CoreClient } from "@meatfirewall/shared"
import { createTauriClient } from "../bridge/tauri.ts"
import { mockVoice, tauriVoice, type VoiceSource } from "../voice/source.ts"

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

/** The mock exists only in development: the imports below are dropped from production builds. */
export async function createAppClient(): Promise<CoreClient> {
  if (import.meta.env.DEV && (!isTauri() || new URLSearchParams(window.location.search).has("mock"))) {
    const { createMockCore } = await import("../bridge/mock/index.ts")
    const { superviseMock } = await import("../bridge/mockSupervisor.ts")
    const search = window.location.search
    const mock = superviseMock(createMockCore({ search }), search)
    ;(window as unknown as { __mfMock?: unknown }).__mfMock = mock
    return mock
  }
  return createTauriClient()
}

export function createVoiceSource(): VoiceSource | null {
  if (isTauri()) return tauriVoice()
  if (!import.meta.env.DEV) return null
  // One per page: React's strict mode asks twice.
  const page = window as unknown as { __mfVoice?: VoiceSource }
  return (page.__mfVoice ??= mockVoice())
}
