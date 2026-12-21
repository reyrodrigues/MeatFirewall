import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toAppError, type AppError, type Brief, type BriefsState, type ModelRef } from "@meatfirewall/shared"
import { useCore, useEvent } from "../../bridge/index.tsx"

export interface UseBriefsResult {
  state: BriefsState | null
  briefsByPath: ReadonlyMap<string, Brief>
  loading: boolean
  error: AppError | null
  startBriefs: (opts?: { force?: boolean; model?: ModelRef }) => Promise<void>
  rebrief: (model?: ModelRef) => Promise<void>
  refetch: () => Promise<void>
}

/**
 * Loads briefs for a PR via `briefs.get` and keeps them live with `briefs.progress`
 * and `brief.updated` events.
 */
export function useBriefs(prId: string | null): UseBriefsResult {
  const core = useCore()
  const [state, setState] = useState<BriefsState | null>(null)
  const [loading, setLoading] = useState(Boolean(prId))
  const [error, setError] = useState<AppError | null>(null)
  const seq = useRef(0)

  const refetch = useCallback(async () => {
    if (!prId) {
      setState(null)
      setLoading(false)
      setError(null)
      return
    }
    const id = ++seq.current
    setLoading(true)
    try {
      const res = await core.call("briefs.get", { prId })
      if (id !== seq.current) return
      setState(res)
      setError(null)
    } catch (err) {
      if (id !== seq.current) return
      setError(toAppError(err))
    } finally {
      if (id === seq.current) setLoading(false)
    }
  }, [core, prId])

  useEffect(() => {
    void refetch()
    return () => {
      seq.current++
    }
  }, [refetch])

  useEvent("briefs.progress", (payload) => {
    if (!prId || payload.prId !== prId) return
    setState((prev) =>
      prev
        ? { ...prev, status: payload.status, done: payload.done, total: payload.total }
        : { status: payload.status, done: payload.done, total: payload.total, error: null, briefs: [], order: [] },
    )
  })

  useEvent("brief.updated", (payload) => {
    if (!prId || payload.prId !== prId) return
    // File briefs have chunkIndex === undefined; chunk briefs are handled by useChunkBrief.
    if (payload.brief.chunkIndex !== undefined) return
    setState((prev) => {
      if (!prev) {
        return {
          status: "running",
          done: 1,
          total: 1,
          error: null,
          briefs: [payload.brief],
          order: [payload.brief.path],
        }
      }
      const nextBriefs = prev.briefs.filter((b) => b.path !== payload.brief.path)
      nextBriefs.push(payload.brief)
      return { ...prev, briefs: nextBriefs }
    })
  })

  const startBriefs = useCallback(
    async (opts?: { force?: boolean; model?: ModelRef }) => {
      if (!prId) return
      setError(null)
      try {
        await core.call("briefs.start", { prId, force: opts?.force, model: opts?.model })
      } catch (err) {
        setError(toAppError(err))
      }
    },
    [core, prId],
  )

  const rebrief = useCallback(
    async (model?: ModelRef) => {
      await startBriefs({ force: true, model })
    },
    [startBriefs],
  )

  const briefsByPath = useMemo(() => {
    const map = new Map<string, Brief>()
    for (const b of state?.briefs ?? []) {
      if (b.chunkIndex === undefined) map.set(b.path, b)
    }
    return map
  }, [state])

  return { state, briefsByPath, loading, error, startBriefs, rebrief, refetch }
}

export interface UseChunkBriefResult {
  brief: Brief | null
  loading: boolean
  error: AppError | null
  retry: () => Promise<void>
}

/**
 * Loads the active chunk brief for a large file via `briefs.chunk` (which also triggers
 * prefetching of the next chunk on the core) and caches prefetched chunks from `brief.updated`.
 */
export function useChunkBrief(
  prId: string | null,
  path: string | null,
  chunkIndex: number | undefined,
): UseChunkBriefResult {
  const core = useCore()
  const cacheRef = useRef<Map<string, Brief>>(new Map())
  const [brief, setBrief] = useState<Brief | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<AppError | null>(null)
  const seq = useRef(0)

  const keyFor = (pId: string, p: string, idx: number) => `${pId}\0${p}\0${idx}`

  const load = useCallback(
    async (bypassCache = false) => {
      if (!prId || !path || chunkIndex === undefined) {
        setBrief(null)
        setLoading(false)
        setError(null)
        return
      }
      const key = keyFor(prId, path, chunkIndex)
      if (!bypassCache) {
        const cached = cacheRef.current.get(key)
        if (cached) {
          setBrief(cached)
          setLoading(false)
          setError(null)
          return
        }
      }
      const id = ++seq.current
      setBrief(null)
      setLoading(true)
      setError(null)
      try {
        const res = await core.call("briefs.chunk", { prId, path, chunkIndex })
        if (id !== seq.current) return
        cacheRef.current.set(key, res.brief)
        setBrief(res.brief)
        setError(null)
      } catch (err) {
        if (id !== seq.current) return
        setError(toAppError(err))
      } finally {
        if (id === seq.current) setLoading(false)
      }
    },
    [core, prId, path, chunkIndex],
  )

  useEffect(() => {
    void load(false)
    return () => {
      seq.current++
    }
  }, [load])

  useEvent("brief.updated", (payload) => {
    if (!prId || payload.prId !== prId) return
    if (payload.brief.chunkIndex === undefined) return
    const k = keyFor(payload.prId, payload.brief.path, payload.brief.chunkIndex)
    cacheRef.current.set(k, payload.brief)
    if (payload.brief.path === path && payload.brief.chunkIndex === chunkIndex) {
      setBrief(payload.brief)
      setLoading(false)
      setError(null)
    }
  })

  const retry = useCallback(() => load(true), [load])

  return { brief, loading, error, retry }
}
