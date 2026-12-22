/** Updates of the app itself. Rust downloads and verifies them (src-tauri/src/update.rs); the person restarts. */
import { invoke } from "@tauri-apps/api/core"
import { useCallback, useEffect, useRef, useState } from "react"
import { fromRejection } from "../bridge/tauri.ts"
import { isTauri } from "./client.ts"

export interface UpdateStatus {
  /** False in development and in builds that were not made as a release. */
  supported: boolean
  current: string
  /** The version that a restart would install. */
  ready: string | null
}

export interface UpdateSource {
  status(): Promise<UpdateStatus>
  /** Downloads a newer version when there is one. */
  check(): Promise<UpdateStatus>
  /** Installs what `check` downloaded and restarts the app. */
  install(): Promise<void>
}

const command = async <T,>(name: string): Promise<T> => {
  try {
    return await invoke<T>(name)
  } catch (err) {
    throw fromRejection(err)
  }
}

const tauriUpdates: UpdateSource = {
  status: () => command("update_status"),
  check: () => command("update_check"),
  install: () => command("update_install"),
}

const NONE: UpdateStatus = { supported: false, current: "", ready: null }

/** In the browser: `?update=none` has nothing newer, `?update=0.2.0` finds that version, `?update=fails` cannot install it. */
function mockUpdates(asked: string): UpdateSource {
  const now: UpdateStatus = { supported: true, current: "0.1.0", ready: null }
  const found = asked === "none" ? null : asked === "fails" ? "0.2.0" : asked
  return {
    status: async () => now,
    check: async () => ({ ...now, ready: found }),
    async install() {
      if (asked === "fails") throw new Error("The update could not be installed. Download the new version instead.")
      ;(window as unknown as { __mfInstalled?: string | null }).__mfInstalled = found
    },
  }
}

export function createUpdateSource(): UpdateSource | null {
  if (isTauri()) return tauriUpdates
  const asked = import.meta.env.DEV ? new URLSearchParams(window.location.search).get("update") : null
  return asked ? mockUpdates(asked) : null
}

/** Not during the first seconds, when the PR on screen is loading. */
export const FIRST_CHECK_MS = 10_000
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000

export interface Updates extends UpdateStatus {
  installing: boolean
  error: string | null
  check(): Promise<UpdateStatus>
  install(): Promise<void>
}

/** `auto` is the setting; undefined while the settings load, and then nothing is asked for. */
export function useUpdates(source: UpdateSource | null, auto: boolean | undefined): Updates {
  const [status, setStatus] = useState(NONE)
  const [installing, setInstalling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busy = useRef(false)

  useEffect(() => {
    source?.status().then(setStatus, () => {})
  }, [source])

  const check = useCallback(async () => {
    if (!source) return NONE
    const next = await source.check()
    setStatus(next)
    return next
  }, [source])

  useEffect(() => {
    if (!status.supported || !auto) return
    // Nobody asked for these, so a failure is only in the log. The next one tries again.
    const quietly = () => void check().catch(() => {})
    const first = setTimeout(quietly, FIRST_CHECK_MS)
    const later = setInterval(quietly, CHECK_EVERY_MS)
    return () => {
      clearTimeout(first)
      clearInterval(later)
    }
  }, [status.supported, auto, check])

  const install = useCallback(async () => {
    if (!source || busy.current) return
    busy.current = true
    setInstalling(true)
    setError(null)
    try {
      await source.install()
      // The app is closing: the button stays as it is.
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setInstalling(false)
      busy.current = false
    }
  }, [source])

  return { ...status, installing, error, check, install }
}
