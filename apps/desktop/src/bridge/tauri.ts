/**
 * CoreClient over Tauri. Commands and events:
 *   core_call {method, params} · set_connection_key {connectionId, key}
 *   core_status · core_restart · open_logs
 *   event "core://event" with payload {method, params}
 *   event "core://status" with payload what core_status returns
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core"
import { listen as tauriListen } from "@tauri-apps/api/event"
import {
  AppError,
  errorCode,
  events,
  methods,
  toAppError,
  type CoreClient,
  type EventName,
  type EventPayload,
  type Input,
  type Method,
  type Output,
} from "@meatfirewall/shared"
import type { CoreState, CoreStatus, CoreSupervisor } from "./status.ts"

export interface TauriDeps {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>
  listen(event: string, handler: (e: { payload: unknown }) => void): Promise<() => void>
}

export interface TauriClient extends CoreClient, CoreSupervisor {
  /** Raw result of the `core_status` command. */
  status(): Promise<unknown>
  /** Resolves once the event listener is attached (events sent before that are lost). */
  ready: Promise<void>
  /** Unsubscribes Tauri event listeners owned by this client. */
  dispose(): void
}

export const CORE_EVENT = "core://event"
export const CORE_STATUS_EVENT = "core://status"

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null

/** Turns whatever a command rejected with into an AppError. */
export function fromRejection(err: unknown): AppError {
  if (err instanceof AppError) return err
  if (typeof err === "string") {
    try {
      const parsed: unknown = JSON.parse(err)
      if (isRecord(parsed)) return fromRejection(parsed)
    } catch {
      /* a plain message */
    }
    return new AppError("internal", err)
  }
  if (isRecord(err)) {
    // Either {code, message, details} or a JSON-RPC error {code: number, message, data: {code, details}}.
    const data = isRecord(err.data) ? err.data : undefined
    const code = [data?.code, err.code].map((c) => errorCode.safeParse(c)).find((r) => r.success)
    const message = typeof err.message === "string" ? err.message : "The core returned an error"
    const details = isRecord(data?.details) ? data.details : isRecord(err.details) ? err.details : undefined
    return new AppError(code?.data ?? "internal", message, details)
  }
  return toAppError(err)
}

const STATES: readonly CoreState[] = ["starting", "running", "restarting", "failed", "stopped"]

/** The supervisor's `Status`, or undefined when it is something else. */
function toStatus(value: unknown): CoreStatus | undefined {
  if (!isRecord(value) || !STATES.includes(value.state as CoreState)) return undefined
  const error = isRecord(value.error) ? fromRejection(value.error) : null
  return {
    state: value.state as CoreState,
    version: typeof value.version === "string" ? value.version : null,
    home: typeof value.home === "string" ? value.home : null,
    restarts: typeof value.restarts === "number" ? value.restarts : 0,
    error: error ? { code: error.code, message: error.message, details: error.details } : null,
  }
}

function describe(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 4)
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("; ")
}

export function createTauriClient(deps: TauriDeps = { invoke: tauriInvoke, listen: tauriListen }): TauriClient {
  const listeners = new Map<string, Set<(payload: never) => void>>()

  const dispatch = (message: unknown) => {
    if (!isRecord(message) || typeof message.method !== "string") return
    if (!Object.hasOwn(events, message.method)) return
    const name = message.method as EventName
    const parsed = events[name].safeParse(message.params)
    if (!parsed.success) {
      console.error(`Dropped a malformed "${name}" event from the core: ${describe(parsed.error)}`)
      return
    }
    for (const cb of [...(listeners.get(name) ?? [])]) {
      try {
        ;(cb as (p: unknown) => void)(parsed.data)
      } catch (err) {
        console.error(`A "${name}" listener failed`, err)
      }
    }
  }

  let disposed = false
  const unlisteners: Array<() => void> = []
  const trackUnlisten = (off: () => void) => {
    if (disposed) off()
    else unlisteners.push(off)
  }

  const ready = deps
    .listen(CORE_EVENT, (e) => dispatch(e.payload))
    .then(
      (off) => {
        trackUnlisten(off)
        return undefined
      },
      (err) => console.error("Could not listen for core events", err),
    )

  const command = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    try {
      return await deps.invoke(cmd, args)
    } catch (err) {
      throw fromRejection(err)
    }
  }

  // Attached on first use, so a client nobody asks about the status stays as quiet as before.
  let status: CoreStatus = { state: "starting", version: null, home: null, restarts: 0, error: null }
  let known = false
  let watching = false
  const watchers = new Set<(status: CoreStatus) => void>()
  const publish = (value: unknown) => {
    const next = toStatus(value)
    if (!next) return console.error("Dropped a malformed core status", value)
    status = next
    known = true
    for (const cb of [...watchers]) cb(next)
  }
  const watch = async () => {
    try {
      // Listen before asking, so no change falls between the two.
      const offStatus = await deps.listen(CORE_STATUS_EVENT, (e) => publish(e.payload))
      trackUnlisten(offStatus)
      if (disposed) return
      const first = await deps.invoke("core_status")
      // An event that arrived meanwhile is newer than this answer.
      if (!disposed && !known) publish(first)
    } catch (err) {
      console.error("Could not follow the core's status", err)
    }
  }

  return {
    ready,
    peekStatus: () => status,
    watchStatus(cb) {
      const entry = (s: CoreStatus) => cb(s)
      watchers.add(entry)
      if (known) cb(status)
      if (!watching) {
        watching = true
        void watch()
      }
      return () => void watchers.delete(entry)
    },
    async restartCore() {
      await command("core_restart")
    },
    async openLogs() {
      await command("open_logs")
    },
    async call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
      const result = await command("core_call", { method, params: input })
      const parsed = methods[method].output.safeParse(result)
      if (!parsed.success) {
        throw new AppError("internal", `The core sent an unexpected answer to ${method} (${describe(parsed.error)})`, { method })
      }
      return parsed.data as Output<M>
    },
    on<E extends EventName>(event: E, cb: (payload: EventPayload<E>) => void) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      const entry = ((payload: EventPayload<E>) => cb(payload)) as (p: never) => void
      set.add(entry)
      return () => void set.delete(entry)
    },
    async setConnectionKey(connectionId, key) {
      await command("set_connection_key", { connectionId, key })
    },
    status: () => command("core_status"),
    dispose() {
      disposed = true
      for (const off of unlisteners.splice(0)) off()
      listeners.clear()
      watchers.clear()
    },
  }
}
