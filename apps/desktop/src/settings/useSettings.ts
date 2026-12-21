import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type AppError, type Settings } from "@meatfirewall/shared"
import { useCore, useQuery } from "../bridge/index.tsx"

export type SettingsPatchInput = Partial<Settings> | ((prev: Settings) => Partial<Settings>)

export interface UseSettingsResult {
  settings: Settings | undefined
  loading: boolean
  saving: boolean
  saved: boolean
  error: AppError | undefined
  update: (patch: SettingsPatchInput) => Promise<Settings | undefined>
  refetch: () => Promise<void>
}

export function useSettings(): UseSettingsResult {
  const client = useCore()
  const query = useQuery("settings.get", {})
  const [localSettings, setLocalSettings] = useState<Settings | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<AppError | undefined>(undefined)
  const mounted = useRef(true)
  const latestSettingsRef = useRef<Settings | undefined>(undefined)
  const latestReqId = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (query.data?.settings && latestReqId.current === 0) {
      latestSettingsRef.current = query.data.settings
      setLocalSettings(query.data.settings)
    }
  }, [query.data])

  const update = useCallback(
    async (patchInput: SettingsPatchInput): Promise<Settings | undefined> => {
      const base = latestSettingsRef.current ?? query.data?.settings
      const patch = typeof patchInput === "function"
        ? (base ? patchInput(base) : {})
        : patchInput

      if (base) {
        const optimistic: Settings = { ...base, ...patch }
        latestSettingsRef.current = optimistic
        setLocalSettings(optimistic)
      }

      const reqId = ++latestReqId.current
      setSaving(true)
      setSaveError(undefined)
      try {
        const res = await client.call("settings.update", { patch: patch as Record<string, unknown> })
        if (mounted.current && reqId === latestReqId.current) {
          latestSettingsRef.current = res.settings
          setLocalSettings(res.settings)
          setSaved(true)
          setSaving(false)
        }
        return res.settings
      } catch (err) {
        if (mounted.current && reqId === latestReqId.current) {
          setSaveError(toAppError(err))
          setSaving(false)
        }
        return undefined
      }
    },
    [client, query.data?.settings],
  )

  return {
    settings: localSettings ?? query.data?.settings,
    loading: query.loading && !localSettings,
    saving,
    saved,
    error: saveError ?? query.error,
    update,
    refetch: query.refetch,
  }
}

export function formatRelativeTime(timestampMs: number | null | undefined): string {
  if (!timestampMs) return "Never"
  const diffSec = Math.round((Date.now() - timestampMs) / 1000)
  if (Math.abs(diffSec) < 60) return "just now"
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} min ago`
  if (diffSec >= 3600 && diffSec < 86400) return `${Math.floor(diffSec / 3600)} hr ago`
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
