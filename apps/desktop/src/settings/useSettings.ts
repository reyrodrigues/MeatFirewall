import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type AppError, type Settings } from "@meatfirewall/shared"
import { useCore, useQuery } from "../bridge/index.tsx"

export type SettingsPatchInput = Partial<Settings> | ((prev: Settings) => Partial<Settings>)

export interface UseSettingsResult {
  /** What is stored, with the changes still on their way applied. */
  settings: Settings | undefined
  loading: boolean
  saving: boolean
  saved: boolean
  /** The oldest change that could not be saved, or why the settings could not be loaded. */
  error: AppError | undefined
  /** Resolves with the stored settings, or undefined when the change was not saved. */
  update: (patch: SettingsPatchInput) => Promise<Settings | undefined>
  /** Sends the failed changes again (or reloads). True when everything was saved. */
  retry: () => Promise<boolean>
  /** Gives up on the failed changes. */
  dismissError: () => void
  refetch: () => Promise<void>
}

interface Change {
  input: SettingsPatchInput
}
interface Failure extends Change {
  /** What the change touched, so a later save of the same thing drops it. */
  touched: string[]
  error: AppError
}

const apply = (base: Settings, input: SettingsPatchInput): Settings => ({
  ...base,
  ...(typeof input === "function" ? input(base) : input),
})

/** Names the values that differ; a list is compared item by item. */
function touchedBy(before: unknown, after: unknown, path = ""): string[] {
  if (Array.isArray(before) && Array.isArray(after)) {
    const items = [...before, ...after].filter((item) => before.includes(item) !== after.includes(item))
    return items.map((item) => `${path}[${JSON.stringify(item)}]`)
  }
  if (before && after && typeof before === "object" && typeof after === "object") {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    return [...keys].flatMap((k) =>
      touchedBy((before as Record<string, unknown>)[k], (after as Record<string, unknown>)[k], `${path}.${k}`),
    )
  }
  return Object.is(before, after) ? [] : [path]
}

export function useSettings(): UseSettingsResult {
  const client = useCore()
  const query = useQuery("settings.get", {})
  const [stored, setStoredState] = useState<Settings | undefined>(undefined)
  const [pending, setPendingState] = useState<Change[]>([])
  const [failed, setFailedState] = useState<Failure[]>([])
  const [savedOnce, setSavedOnce] = useState(false)
  // The refs are what the queued saves read; the state is what is rendered.
  const storedRef = useRef(stored)
  const pendingRef = useRef(pending)
  const failedRef = useRef(failed)
  const queue = useRef<Promise<unknown>>(Promise.resolve())

  const setStored = (next: Settings) => setStoredState((storedRef.current = next))
  const setPending = (next: Change[]) => setPendingState((pendingRef.current = next))
  const setFailed = (next: Failure[]) => setFailedState((failedRef.current = next))

  useEffect(() => {
    // While a save is on its way its answer is newer than anything read before it.
    if (query.data && pendingRef.current.length === 0) setStored(query.data.settings)
  }, [query.data])

  /** One save at a time: each patch is built on what is really stored, never on a change that failed. */
  const update = useCallback(
    (input: SettingsPatchInput): Promise<Settings | undefined> => {
      const change: Change = { input }
      setPending([...pendingRef.current, change])
      const next = queue.current.then(async () => {
        let touched: string[] = []
        try {
          const base = storedRef.current ?? (await client.call("settings.get", {})).settings
          const patch = typeof input === "function" ? input(base) : input
          touched = touchedBy(base, { ...base, ...patch })
          const { settings } = await client.call("settings.update", { patch: patch })
          setStored(settings)
          setSavedOnce(true)
          setFailed(failedRef.current.filter((f) => !f.touched.every((t) => touched.includes(t))))
          return settings
        } catch (err) {
          setFailed([...failedRef.current, { input, touched, error: toAppError(err) }])
          return undefined
        } finally {
          setPending(pendingRef.current.filter((c) => c !== change))
        }
      })
      queue.current = next
      return next
    },
    [client],
  )

  const refetch = query.refetch
  const retry = useCallback(async () => {
    const again = failedRef.current
    setFailed([])
    if (again.length === 0) {
      await refetch()
      return true
    }
    const results = await Promise.all(again.map((f) => update(f.input)))
    return results.every(Boolean)
  }, [update, refetch])

  const dismissError = useCallback(() => setFailed([]), [])

  const base = stored ?? query.data?.settings
  return {
    settings: base && pending.reduce((s, c) => apply(s, c.input), base),
    loading: query.loading && !base,
    saving: pending.length > 0,
    saved: savedOnce && pending.length === 0 && failed.length === 0,
    error: failed[0]?.error ?? query.error,
    update,
    retry,
    dismissError,
    refetch,
  }
}

export function formatRelativeTime(timestampMs: number | null | undefined): string {
  if (!timestampMs) return "Never"
  const diffSec = Math.round((Date.now() - timestampMs) / 1000)
  if (Math.abs(diffSec) < 60) return "just now"
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} min ago`
  if (diffSec >= 3600 && diffSec < 86400) return `${Math.floor(diffSec / 3600)} hr ago`
  const days = Math.floor(diffSec / 86_400)
  if (days >= 1 && days < 30) return days === 1 ? "yesterday" : `${days} days ago`
  return new Date(timestampMs).toLocaleDateString()
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB"]
  let val = bytes / 1024
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]}`
}
