/** Which core the app talks to, and the wrapper that watches what the diff pane shows. */
import type { CoreClient, Input, Method, Output } from "@meatfirewall/shared"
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

/**
 * Watches the diff one diff pane asks for. It applies answers as `useQuery` does (only the
 * newest request counts), so what it reports is what the pane shows.
 */
export function watchDiff(
  inner: CoreClient,
  target: { prId: string; path: string },
  onShown: (diff: Output<"files.diff">) => void,
  onFailed: () => void,
): CoreClient {
  let latest = 0
  return {
    on: (event, cb) => inner.on(event, cb),
    setConnectionKey: (id, key) => inner.setConnectionKey(id, key),
    async call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
      const wanted = input as { prId?: string; path?: string }
      if (method !== "files.diff" || wanted.prId !== target.prId || wanted.path !== target.path) return inner.call(method, input)
      const id = ++latest
      try {
        const result = await inner.call(method, input)
        if (id === latest) onShown(result as Output<"files.diff">)
        return result
      } catch (err) {
        if (id === latest) onFailed()
        throw err
      }
    },
  }
}
