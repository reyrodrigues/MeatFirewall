/** How the UI reaches the core. See docs/reports/0B-ui.md. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  toAppError,
  type AppError,
  type CoreClient,
  type EventName,
  type EventPayload,
  type Input,
  type Method,
  type Output,
} from "@meatfirewall/shared"
import { createMockCore } from "./mock/index.ts"
import { superviseMock } from "./mockSupervisor.ts"
import { isSupervised, onCoreRestarted, RUNNING, type CoreStatus } from "./status.ts"
import { createTauriClient } from "./tauri.ts"

export interface BridgeEnv {
  /** window.location.search */
  search: string
  isTauri: boolean
  isDev: boolean
}

export type BridgeChoice = "tauri" | "mock"

/** The mock is used only when asked for with `?mock=`, or in a dev build outside Tauri. */
export function chooseBridge(env: BridgeEnv): BridgeChoice {
  if (new URLSearchParams(env.search).has("mock")) return "mock"
  if (env.isTauri) return "tauri"
  if (env.isDev) return "mock"
  throw new Error("MeatFirewall core is not available: this build is not running inside the app. Add ?mock=default to use sample data.")
}

function currentEnv(): BridgeEnv {
  return {
    search: typeof window === "undefined" ? "" : window.location.search,
    isTauri: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
    isDev: import.meta.env.DEV,
  }
}

export function createCoreClient(env: BridgeEnv = currentEnv()): CoreClient {
  if (chooseBridge(env) === "tauri") return createTauriClient()
  const mock = superviseMock(createMockCore({ search: env.search }), env.search)
  // Lets tests and the console drive the mock (push a commit, wait for jobs).
  if (typeof window !== "undefined") (window as unknown as { __mfMock?: unknown }).__mfMock = mock
  return mock
}

// One per page: StrictMode runs state initialisers twice, and two mocks would not share data.
let shared: CoreClient | undefined

// The client the screens are using, for the commands that are plain functions.
let active: CoreClient | undefined

const CoreContext = createContext<CoreClient | null>(null)

/** Pass `client` in tests; without it the client is chosen from the environment, once. */
export function CoreProvider({ client, children }: { client?: CoreClient; children: ReactNode }) {
  const value = client ?? (shared ??= createCoreClient())
  active = value
  return <CoreContext.Provider value={value}>{children}</CoreContext.Provider>
}

export function useCore(): CoreClient {
  const client = useContext(CoreContext)
  if (!client) throw new Error("useCore() needs a <CoreProvider> above it")
  return client
}

export interface QueryResult<M extends Method> {
  data: Output<M> | undefined
  error: AppError | undefined
  /** True while a request for the current input is in flight, including refetches. */
  loading: boolean
  /** Asks again, keeping the current data on screen. Resolves when the answer is applied. */
  refetch(): Promise<void>
}

/**
 * Calls a method and keeps the answer. A changed method or input clears the data; only the
 * newest request's answer is ever applied.
 */
export function useQuery<M extends Method>(method: M, input: Input<M>, options: { enabled?: boolean } = {}): QueryResult<M> {
  const client = useCore()
  const enabled = options.enabled ?? true
  const key = `${method} ${JSON.stringify(input)}`
  const [state, setState] = useState<{ key: string; data?: Output<M>; error?: AppError; pending: number }>({ key, pending: 0 })
  const latest = useRef(0)
  // Read through a ref so a `refetch` captured before the input changed asks for the current one.
  const request = useRef({ method, input, key })
  request.current = { method, input, key }

  const run = useCallback(async () => {
    const { method, input, key } = request.current
    const id = ++latest.current
    setState((s) => (s.key === key ? { ...s, pending: id } : { key, pending: id }))
    try {
      const data = await client.call(method, input)
      if (id === latest.current) setState({ key, data, pending: 0 })
    } catch (err) {
      if (id === latest.current) setState((s) => ({ key, data: s.key === key ? s.data : undefined, error: toAppError(err), pending: 0 }))
    }
  }, [client])

  useEffect(() => {
    if (enabled) void run()
    return () => {
      latest.current += 1
    }
  }, [enabled, key, run])

  // A core that came back may hold something else, and calls made while it was down failed.
  useEffect(() => (enabled ? onCoreRestarted(client, () => void run()) : undefined), [client, enabled, run])

  const current = enabled && state.key === key
  const data = current ? state.data : undefined
  const error = current ? state.error : undefined
  const loading = enabled && (!current || state.pending !== 0 || (state.data === undefined && state.error === undefined))
  return useMemo(() => ({ data, error, loading, refetch: run }), [data, error, loading, run])
}

/** Subscribes for as long as the component is mounted. `cb` may change freely. */
export function useEvent<E extends EventName>(event: E, cb: (payload: EventPayload<E>) => void): void {
  const client = useCore()
  const ref = useRef(cb)
  ref.current = cb
  useEffect(() => client.on(event, (payload) => ref.current(payload)), [client, event])
}

/** What the core process is doing. A client without a supervisor is always "running". */
export function useCoreStatus(): CoreStatus {
  const client = useCore()
  const [status, setStatus] = useState(() => (isSupervised(client) ? client.peekStatus() : RUNNING))
  useEffect(() => (isSupervised(client) ? client.watchStatus(setStatus) : setStatus(RUNNING)), [client])
  return status
}

const current = (): CoreClient => active ?? (shared ??= createCoreClient())

/** For the "core stopped" screen. Does nothing while the core is starting or running. */
export async function restartCore(): Promise<void> {
  const client = current()
  if (isSupervised(client)) await client.restartCore()
}

/** Shows the log folder in Finder. */
export async function openLogs(): Promise<void> {
  const client = current()
  if (isSupervised(client)) await client.openLogs()
}

export { onCoreRestarted, type CoreState, type CoreStatus } from "./status.ts"
