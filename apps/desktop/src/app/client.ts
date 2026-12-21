/** Which core the app talks to, and two thin wrappers the window needs around it. */
import type { CoreClient, EventName, EventPayload, Input, Method, Output } from "@meatfirewall/shared"
import { createTauriClient } from "../bridge/tauri.ts"

export const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window

/** The mock exists only in development: the import below is dropped from production builds. */
export async function createAppClient(): Promise<CoreClient> {
  if (import.meta.env.DEV && (!isTauri() || new URLSearchParams(window.location.search).has("mock"))) {
    const { createMockCore } = await import("../bridge/mock/index.ts")
    const mock = createMockCore({ search: window.location.search })
    ;(window as unknown as { __mfMock?: unknown }).__mfMock = mock
    return mock
  }
  return createTauriClient()
}

export interface RelayClient extends CoreClient {
  /** Tell the panes to ask again, e.g. after the core restarted. */
  emitLocal<E extends EventName>(event: E, payload: EventPayload<E>): void
}

export function createRelayClient(inner: CoreClient): RelayClient {
  const local = new Map<EventName, Set<(payload: never) => void>>()
  return {
    call: (method, input) => inner.call(method, input),
    setConnectionKey: (id, key) => inner.setConnectionKey(id, key),
    on(event, cb) {
      let set = local.get(event)
      if (!set) local.set(event, (set = new Set()))
      const entry = cb as (payload: never) => void
      set.add(entry)
      const off = inner.on(event, cb)
      return () => {
        set.delete(entry)
        off()
      }
    },
    emitLocal(event, payload) {
      for (const cb of [...(local.get(event) ?? [])]) (cb as (p: typeof payload) => void)(payload)
    },
  }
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
