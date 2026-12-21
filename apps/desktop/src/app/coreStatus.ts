/**
 * Core status. Adapter only: src/bridge is getting `useCoreStatus`, `restartCore` and
 * `openLogs`. When it has them, replace this file's body with
 * `export { useCoreStatus, restartCore, openLogs } from "../bridge/index.tsx"`
 * (and check the field names below against it).
 */
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { useEffect, useState } from "react"
import { isTauri } from "./client.ts"

export interface CoreStatus {
  state: "starting" | "running" | "restarting" | "failed" | "stopped"
  error?: string
}

const STATES: ReadonlyArray<CoreStatus["state"]> = ["starting", "running", "restarting", "failed", "stopped"]

export function parseStatus(raw: unknown): CoreStatus | null {
  if (typeof raw !== "object" || raw === null) return null
  const { state, error } = raw as { state?: unknown; error?: unknown }
  if (!STATES.includes(state as CoreStatus["state"])) return null
  const message = typeof error === "string" ? error : (error as { message?: unknown } | null | undefined)?.message
  return { state: state as CoreStatus["state"], ...(typeof message === "string" ? { error: message } : {}) }
}

/** Development and tests: drive the status without the shell. */
const DEV_EVENT = "mf:core-status"

export function useCoreStatus(): CoreStatus {
  const [status, setStatus] = useState<CoreStatus>({ state: "running" })
  useEffect(() => {
    let alive = true
    const apply = (raw: unknown) => {
      const next = parseStatus(raw)
      if (alive && next) setStatus(next)
    }
    if (!isTauri()) {
      if (!import.meta.env.DEV) return
      const onDev = (e: Event) => apply((e as CustomEvent).detail)
      window.addEventListener(DEV_EVENT, onDev)
      return () => window.removeEventListener(DEV_EVENT, onDev)
    }
    // Listen first, then ask, so a change in between is not lost.
    let heard = false
    const off = listen("core://status", (e) => {
      heard = true
      apply(e.payload)
    })
    void off.then(() => invoke("core_status")).then((raw) => !heard && apply(raw), (err) => console.error("core_status failed", err))
    return () => {
      alive = false
      void off.then((stop) => stop())
    }
  }, [])
  return status
}

export async function restartCore(): Promise<void> {
  if (isTauri()) await invoke("core_restart")
  else if (import.meta.env.DEV) window.dispatchEvent(new CustomEvent(DEV_EVENT, { detail: { state: "running" } }))
}

export async function openLogs(): Promise<void> {
  if (isTauri()) await invoke("open_logs")
}
