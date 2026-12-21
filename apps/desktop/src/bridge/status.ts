/**
 * The life of the core process: what `core_status` returns and `core://status` carries
 * (apps/desktop/src-tauri/supervisor). Free of React and of the mock.
 */
import type { AppError, CoreClient, ErrorCode } from "@meatfirewall/shared"

export type CoreState = "starting" | "running" | "restarting" | "failed" | "stopped"

export interface CoreStatus {
  state: CoreState
  version: string | null
  home: string | null
  /** Automatic restarts inside the supervisor's current window. */
  restarts: number
  error: { code: ErrorCode; message: string; details?: AppError["details"] } | null
}

export const RUNNING: CoreStatus = { state: "running", version: null, home: null, restarts: 0, error: null }

/** Extra abilities of a client whose core is a separate process. A plain CoreClient has none. */
export interface CoreSupervisor {
  peekStatus(): CoreStatus
  /** Calls `cb` with the current status, if known, and then on every change. */
  watchStatus(cb: (status: CoreStatus) => void): () => void
  restartCore(): Promise<void>
  openLogs(): Promise<void>
}

export const isSupervised = (client: CoreClient): client is CoreClient & CoreSupervisor => "watchStatus" in client

const monitors = new WeakMap<CoreClient, Set<() => void>>()

/**
 * Calls `cb` each time the core is running again after it was lost, so that whatever came from
 * it can be asked for again. The first start does not count.
 */
export function onCoreRestarted(client: CoreClient, cb: () => void): () => void {
  if (!isSupervised(client)) return () => {}
  let listeners = monitors.get(client)
  if (!listeners) {
    const set = new Set<() => void>()
    monitors.set(client, (listeners = set))
    let ran = false
    let lost = false
    let restarts = 0
    // Never unsubscribed: the history must survive the last screen that asked.
    client.watchStatus((s) => {
      if (s.state !== "running") {
        if (s.state !== "starting" || ran) lost = true
        return
      }
      const again = lost || (ran && s.restarts > restarts)
      ran = true
      lost = false
      restarts = s.restarts
      if (again) for (const listener of [...set]) listener()
    })
  }
  const entry = () => cb()
  listeners.add(entry)
  return () => void listeners.delete(entry)
}
