/**
 * CoreClient over Tauri. Commands and events:
 *   core_call {method, params} · set_connection_key {connectionId, key} · core_status
 *   event "core://event" with payload {method, params}
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core"
import { listen as tauriListen } from "@tauri-apps/api/event"
import {
  AppError, errorCode, events, methods, toAppError,
  type CoreClient, type ErrorCode, type EventName, type EventPayload, type Input, type Method, type Output,
} from "@meatfirewall/shared"

export interface TauriDeps {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>
  listen(event: string, handler: (e: { payload: unknown }) => void): Promise<() => void>
}

export interface TauriClient extends CoreClient {
  /** Raw result of the `core_status` command. Its shape is not part of the contract yet. */
  status(): Promise<unknown>
  /** Resolves once the event listener is attached (events sent before that are lost). */
  ready: Promise<void>
}

export const CORE_EVENT = "core://event"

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
    return new AppError((code?.data ?? "internal") as ErrorCode, message, details)
  }
  return toAppError(err)
}

function describe(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return error.issues.slice(0, 4).map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`).join("; ")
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

  const ready = deps.listen(CORE_EVENT, (e) => dispatch(e.payload)).then(
    () => undefined,
    (err) => console.error("Could not listen for core events", err),
  )

  const command = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    try {
      return await deps.invoke(cmd, args)
    } catch (err) {
      throw fromRejection(err)
    }
  }

  return {
    ready,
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
  }
}
