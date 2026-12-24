import { useCallback, useMemo, useState } from "react"
import { toAppError, type AppError, type Connection, type ModelInfo, type Output } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "./index.tsx"
import { isUnsavedConnection } from "../settings/models/tempConnections.ts"

const EMPTY_CONNECTIONS: readonly Connection[] = []
const EMPTY_MODELS: readonly ModelInfo[] = []
const EMPTY_MODEL_ERRORS: readonly Output<"models.list">["errors"][number][] = []

export interface UseToolsStatusResult {
  data: Output<"tools.status"> | undefined
  loading: boolean
  rechecking: boolean
  error: AppError | null
  queryError: AppError | undefined
  recheckError: AppError | null
  recheck: () => Promise<Output<"tools.status"> | undefined>
  refetch: () => Promise<void>
}

/** Queries `tools.status` and provides a `recheck()` action that forces a fresh binary/auth probe. */
export function useToolsStatus(): UseToolsStatusResult {
  const client = useCore()
  const query = useQuery("tools.status", {})
  const [fresh, setFresh] = useState<Output<"tools.status"> | null>(null)
  const [rechecking, setRechecking] = useState(false)
  const [recheckError, setRecheckError] = useState<AppError | null>(null)

  const recheck = useCallback(async () => {
    setRechecking(true)
    setRecheckError(null)
    try {
      const res = await client.call("tools.status", { recheck: true })
      setFresh(res)
      return res
    } catch (err) {
      setRecheckError(toAppError(err))
      return undefined
    } finally {
      setRechecking(false)
    }
  }, [client])

  const refetch = useCallback(async () => {
    setFresh(null)
    setRecheckError(null)
    await query.refetch()
  }, [query])

  const data = fresh ?? query.data
  const error = recheckError ?? (data ? null : (query.error ?? null))

  return {
    data,
    loading: query.loading,
    rechecking,
    error,
    queryError: query.error,
    recheckError,
    recheck,
    refetch,
  }
}

export interface UseConnectionsAndModelsOptions {
  /** Whether to fetch `connections.list` (default: true). */
  connections?: boolean
  /** Whether to fetch `models.list` (default: true). */
  models?: boolean
  /** Exclude unsaved temporary connections currently being tested in a form (default: true). */
  filterUnsaved?: boolean
}

/** Shared hook for `connections.list` + `models.list` with live `models.changed` updates and refresh-all. */
export function useConnectionsAndModels(options: UseConnectionsAndModelsOptions = {}) {
  const fetchConnections = options.connections ?? true
  const fetchModels = options.models ?? true
  const filterUnsaved = options.filterUnsaved ?? true

  const client = useCore()
  const connQuery = useQuery("connections.list", {}, { enabled: fetchConnections })
  const modelsQuery = useQuery("models.list", {}, { enabled: fetchModels })
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const refetch = useCallback(async () => {
    const tasks: Promise<void>[] = []
    if (fetchConnections) tasks.push(connQuery.refetch())
    if (fetchModels) tasks.push(modelsQuery.refetch())
    await Promise.all(tasks)
  }, [fetchConnections, fetchModels, connQuery, modelsQuery])

  useEvent("models.changed", () => void refetch())

  const refreshAll = useCallback(async () => {
    setRefreshing(true)
    setRefreshError(null)
    try {
      await client.call("models.list", { refresh: true })
    } catch (err) {
      setRefreshError(toAppError(err).message)
    } finally {
      await refetch()
      setRefreshing(false)
    }
  }, [client, refetch])

  const rawConnections = connQuery.data?.connections
  const rawModels = modelsQuery.data?.models
  const rawErrors = modelsQuery.data?.errors

  const connections = useMemo(
    () =>
      rawConnections ? (filterUnsaved ? rawConnections.filter((c) => !isUnsavedConnection(c.id)) : rawConnections) : EMPTY_CONNECTIONS,
    [rawConnections, filterUnsaved],
  )
  const models = useMemo(
    () => (rawModels ? (filterUnsaved ? rawModels.filter((m) => !isUnsavedConnection(m.connectionId)) : rawModels) : EMPTY_MODELS),
    [rawModels, filterUnsaved],
  )
  const modelErrors = useMemo(
    () => (rawErrors ? (filterUnsaved ? rawErrors.filter((e) => !isUnsavedConnection(e.connectionId)) : rawErrors) : EMPTY_MODEL_ERRORS),
    [rawErrors, filterUnsaved],
  )

  return {
    connections,
    models,
    modelErrors,
    connQuery,
    modelsQuery,
    loading: (fetchConnections && connQuery.loading) || (fetchModels && modelsQuery.loading),
    refreshing,
    refreshError,
    clearRefreshError: () => setRefreshError(null),
    refetch,
    refreshAll,
  }
}
