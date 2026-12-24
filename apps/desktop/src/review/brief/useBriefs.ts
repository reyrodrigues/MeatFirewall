import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toAppError, type AppError, type Brief, type BriefsState, type ModelRef } from "@meatfirewall/shared"
import { onCoreRestarted, useCore, useEvent } from "../../bridge/index.tsx"

export interface UseBriefsResult {
  state: BriefsState | null
  briefsByPath: ReadonlyMap<string, Brief>
  /** False after incremental `brief.updated` patches arrive, until server `order` is resynced via `briefs.get`. */
  orderSynced: boolean
  loading: boolean
  error: AppError | null
  /** Set when `briefs.get` itself failed, so trying again means asking again, not briefing. */
  loadError: AppError | null
  startBriefs: (opts?: { force?: boolean; model?: ModelRef }) => Promise<void>
  rebrief: (model?: ModelRef) => Promise<void>
  refetch: () => Promise<void>
}

interface Entry {
  prId: string
  state: BriefsState | null
  orderSynced: boolean
  loading: boolean
  loadError: AppError | null
  startError: AppError | null
}

/**
 * Loads briefs for a PR via `briefs.get` and keeps them live with `briefs.progress`,
 * `brief.updated` and `pr.updated` events. Everything is kept with its PR, so one PR's briefs
 * are never shown under another and late answers are ignored.
 */
export function useBriefs(prId: string | null): UseBriefsResult {
  const core = useCore()
  const [stored, setStored] = useState<Entry | null>(null)
  const current = useRef(prId)
  current.current = prId
  const seq = useRef(0)

  const update = useCallback((id: string, change: (entry: Entry) => Partial<Entry>) => {
    if (current.current !== id) return
    setStored((prev) => {
      const entry =
        prev?.prId === id
          ? prev
          : { prId: id, state: null, orderSynced: true, loading: true, loadError: null, startError: null }
      return { ...entry, ...change(entry) }
    })
  }, [])

  const refetch = useCallback(async () => {
    if (!prId) return
    const request = ++seq.current
    update(prId, () => ({ loading: true }))
    try {
      const res = await core.call("briefs.get", { prId })
      if (request === seq.current) update(prId, () => ({ state: res, orderSynced: true, loading: false, loadError: null }))
    } catch (err) {
      if (request === seq.current) update(prId, () => ({ loading: false, loadError: toAppError(err) }))
    }
  }, [core, prId, update])

  useEffect(() => {
    void refetch()
    return () => {
      seq.current += 1
    }
  }, [refetch])

  // A core that came back may hold something else, and calls made while it was down failed.
  useEffect(
    () =>
      onCoreRestarted(core, () => {
        if (!prId) return
        update(prId, () => ({ startError: null }))
        void refetch()
      }),
    [core, prId, update, refetch],
  )

  useEvent("briefs.progress", (payload) => {
    if (!prId || payload.prId !== prId) return
    update(prId, (entry) => ({
      state: {
        ...(entry.state ?? { error: null, briefs: [], order: [] }),
        status: payload.status,
        done: payload.done,
        total: payload.total,
        ...(payload.status === "running" ? { error: null } : {}),
      },
      ...(payload.status === "running" ? { startError: null } : {}),
    }))
    // On error, ask for the reason; on done, resync the authoritative server order once.
    if (payload.status === "error" || payload.status === "done") void refetch()
  })

  useEvent("pr.updated", (payload) => {
    if (prId && payload.prId === prId) void refetch()
  })

  useEvent("brief.updated", (payload) => {
    if (!prId || payload.prId !== prId) return
    // File briefs have chunkIndex === undefined; chunk briefs are handled by useChunkBrief.
    if (payload.brief.chunkIndex !== undefined) return
    update(prId, (entry) => ({
      orderSynced: false,
      state: entry.state
        ? { ...entry.state, briefs: [...entry.state.briefs.filter((b) => b.path !== payload.brief.path), payload.brief] }
        : { status: "running", done: 1, total: 1, error: null, briefs: [payload.brief], order: [payload.brief.path] },
    }))
  })

  const startBriefs = useCallback(
    async (opts?: { force?: boolean; model?: ModelRef }) => {
      if (!prId) return
      update(prId, () => ({ startError: null }))
      try {
        await core.call("briefs.start", { prId, force: opts?.force, model: opts?.model })
      } catch (err) {
        update(prId, () => ({ startError: toAppError(err) }))
      }
    },
    [core, prId, update],
  )

  const rebrief = useCallback(
    async (model?: ModelRef) => {
      await startBriefs({ force: true, model })
    },
    [startBriefs],
  )

  const entry = stored && stored.prId === prId ? stored : null
  const state = entry?.state ?? null

  const briefsByPath = useMemo(() => {
    const map = new Map<string, Brief>()
    for (const b of state?.briefs ?? []) {
      if (b.chunkIndex === undefined) map.set(b.path, b)
    }
    return map
  }, [state])

  return {
    state,
    briefsByPath,
    orderSynced: entry?.orderSynced ?? true,
    loading: Boolean(prId) && (entry?.loading ?? true),
    error: entry?.loadError ?? entry?.startError ?? null,
    loadError: entry?.loadError ?? null,
    startBriefs,
    rebrief,
    refetch,
  }
}

export interface UseChunkBriefResult {
  brief: Brief | null
  loading: boolean
  error: AppError | null
  retry: () => Promise<void>
  /** Forgets cached chunk briefs and asks again for the one shown. */
  invalidate: () => void
}

interface ChunkEntry {
  key: string | null
  brief: Brief | null
  loading: boolean
  error: AppError | null
}

/**
 * Loads the active chunk brief for a large file via `briefs.chunk` (which also triggers
 * prefetching of the next chunk on the core) and caches prefetched chunks from `brief.updated`.
 *
 * A chunk brief is only good for the diff it was written for: pass the file's `diffHash` to drop
 * it the moment that changes. `pr.updated` and a new briefing run check it again.
 */
export function useChunkBrief(
  prId: string | null,
  path: string | null,
  chunkIndex: number | undefined,
  diffHash?: string,
): UseChunkBriefResult {
  const core = useCore()
  const keyFor = (pId: string, p: string, idx: number, hash = "") => `${pId}\0${p}\0${idx}\0${hash}`
  const key = prId && path && chunkIndex !== undefined ? keyFor(prId, path, chunkIndex, diffHash) : null

  const cacheRef = useRef<Map<string, Brief>>(new Map())
  const [stored, setStored] = useState<ChunkEntry>({ key: null, brief: null, loading: false, error: null })
  const seq = useRef(0)

  const load = useCallback(
    async (again: "no" | "retry" | "revalidate" = "no") => {
      const request = ++seq.current
      if (!key || !prId || !path || chunkIndex === undefined) return
      const cached = again === "no" ? cacheRef.current.get(key) : undefined
      if (cached) return setStored({ key, brief: cached, loading: false, error: null })
      // While checking again, keep showing what is there; `loading` tells autopilot to wait.
      setStored((prev) => ({ key, brief: again === "revalidate" && prev.key === key ? prev.brief : null, loading: true, error: null }))
      try {
        const res = await core.call("briefs.chunk", { prId, path, chunkIndex })
        if (request !== seq.current) return
        cacheRef.current.set(key, res.brief)
        setStored({ key, brief: res.brief, loading: false, error: null })
      } catch (err) {
        if (request === seq.current) setStored({ key, brief: null, loading: false, error: toAppError(err) })
      }
    },
    [core, key, prId, path, chunkIndex],
  )

  useEffect(() => {
    void load()
    return () => {
      seq.current += 1
    }
  }, [load])

  const entry: ChunkEntry =
    stored.key === key
      ? stored
      : { key, brief: (key && cacheRef.current.get(key)) || null, loading: Boolean(key && !cacheRef.current.has(key)), error: null }

  const invalidate = useCallback(() => {
    cacheRef.current.clear()
    void load("revalidate")
  }, [load])

  useEffect(() => onCoreRestarted(core, invalidate), [core, invalidate])

  useEvent("pr.updated", (payload) => {
    if (!prId || payload.prId !== prId) return
    // A failed request is not repeated by itself: that costs money. Retry does it.
    if (entry.error) cacheRef.current.clear()
    else invalidate()
  })

  const run = useRef<{ prId: string; status: string; done: number } | null>(null)
  useEvent("briefs.progress", (payload) => {
    if (!prId || payload.prId !== prId) return
    const last = run.current?.prId === prId ? run.current : null
    run.current = { prId, status: payload.status, done: payload.done }
    if (payload.status === "running" && (last?.status !== "running" || payload.done < last.done)) invalidate()
  })

  useEvent("brief.updated", (payload) => {
    if (!prId || payload.prId !== prId || payload.brief.chunkIndex === undefined) return
    if (payload.brief.path !== path) return
    const updated = keyFor(prId, path, payload.brief.chunkIndex, diffHash)
    cacheRef.current.set(updated, payload.brief)
    if (updated === key) setStored({ key, brief: payload.brief, loading: false, error: null })
  })

  const retry = useCallback(() => load("retry"), [load])

  return { brief: entry.brief, loading: entry.loading, error: entry.error, retry, invalidate }
}
