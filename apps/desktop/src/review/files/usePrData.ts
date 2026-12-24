import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { AppError, PRSummary, PRView } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../../bridge/index.tsx"

export interface UsePrDataResult {
  /** Those to list: without the merged and closed ones. */
  prs: readonly PRSummary[] | undefined
  /** Those that can be on screen, also when they are merged or closed. */
  all: readonly PRSummary[] | undefined
  prsLoading: boolean
  /** The list is empty so far, and GitHub is still being asked. */
  checking: boolean
  /** Whether GitHub has said which are theirs. */
  theirs: "asking" | "known" | "failed" | undefined
  prsError: AppError | undefined
  prId: string | null
  view: PRView | undefined
  viewLoading: boolean
  viewError: AppError | undefined
  refreshing: boolean
  refetchList: () => Promise<void>
  refetchView: () => Promise<void>
  addPr: (url: string) => Promise<string>
  refreshPr: () => Promise<void>
  closePr: (id: string) => Promise<string | null>
}

/**
 * Single owner of `prs.list` and `prs.get` for the review window.
 * Batches burst core events (`prs.changed`, `capture.received`, `pr.updated`) into one refetch per microtask
 * and handles falling back when a selected PR has been removed.
 */
export function usePrData(
  wantedPrId: string | null,
  onFallbackPr?: (nextPrId: string | null) => void,
  /** Opens nothing by itself while no pull request has been chosen. */
  hold = false,
): UsePrDataResult {
  const core = useCore()
  const [refreshing, setRefreshing] = useState(false)

  const prsQuery = useQuery("prs.list", {})
  const all = prsQuery.data?.prs
  const prs = useMemo(() => all?.filter((p) => !p.ended), [all])
  const listed = prs !== undefined
  const wantedMissing = listed && Boolean(wantedPrId) && !all?.some((p) => p.id === wantedPrId)

  // A PR missing from the list may only be newer than it, so ask once more before falling back.
  const [recheckedPr, setRecheckedPr] = useState<string | null>(null)
  const gone = wantedMissing && recheckedPr === wantedPrId && !prsQuery.loading
  const prId = !listed ? (wantedPrId ?? null) : wantedPrId && !gone ? wantedPrId : hold ? null : (prs[0]?.id ?? null)

  useEffect(() => {
    if (!wantedMissing) {
      if (listed) setRecheckedPr(null)
    } else if (!prsQuery.loading && recheckedPr !== wantedPrId) {
      setRecheckedPr(wantedPrId)
      void prsQuery.refetch()
    }
  }, [wantedMissing, listed, wantedPrId, recheckedPr, prsQuery])

  const onFallbackRef = useRef(onFallbackPr)
  onFallbackRef.current = onFallbackPr
  const reportedPr = useRef<string | null>(null)
  useEffect(() => {
    if (!listed || prsQuery.loading) return
    if (prId === wantedPrId) {
      reportedPr.current = null
      return
    }
    const report = `${wantedPrId}>${prId}`
    if (reportedPr.current === report) return
    reportedPr.current = report
    onFallbackRef.current?.(prId)
  }, [listed, prsQuery.loading, prId, wantedPrId])

  const viewQuery = useQuery("prs.get", { prId: prId ?? "" }, { enabled: Boolean(prId) })
  const view: PRView | undefined = viewQuery.data?.pr.id === prId ? viewQuery.data : undefined

  // Collect burst events and run each needed refetch at most once per microtask.
  const due = useRef(new Set<() => Promise<void>>())
  const schedule = (...queries: Array<{ refetch: () => Promise<void> }>) => {
    if (due.current.size === 0) {
      queueMicrotask(() => {
        const run = [...due.current]
        due.current.clear()
        for (const fn of run) void fn()
      })
    }
    for (const q of queries) due.current.add(q.refetch)
  }

  useEvent("prs.changed", () => (prId ? schedule(prsQuery, viewQuery) : schedule(prsQuery)))
  // Coming back to the window is when something may be new on GitHub. The core asks it at most every two minutes.
  const relist = useRef(prsQuery.refetch)
  relist.current = prsQuery.refetch
  useEffect(() => {
    const onFocus = () => void relist.current()
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [])
  useEvent("capture.received", () => schedule(prsQuery))
  useEvent("pr.updated", (e) => {
    if (prId && e.prId === prId) schedule(viewQuery)
  })

  const addPr = useCallback(
    async (url: string) => {
      const { prId: added } = await core.call("prs.add", { url })
      await prsQuery.refetch()
      return added
    },
    [core, prsQuery],
  )

  const refreshPr = useCallback(async () => {
    if (!prId) {
      await prsQuery.refetch()
      return
    }
    setRefreshing(true)
    try {
      await core.call("prs.refresh", { prId })
      await Promise.all([viewQuery.refetch(), prsQuery.refetch()])
    } finally {
      setRefreshing(false)
    }
  }, [core, prId, viewQuery, prsQuery])

  const closePr = useCallback(
    async (id: string) => {
      await core.call("prs.close", { prId: id })
      await prsQuery.refetch()
      if (id === prId) {
        const remaining = (prs ?? []).filter((p) => p.id !== id)
        return remaining[0]?.id ?? null
      }
      return prId
    },
    [core, prsQuery, prs, prId],
  )

  return {
    prs,
    all,
    prsLoading: prsQuery.loading,
    checking: prsQuery.data?.checking ?? false,
    theirs: prsQuery.data?.theirs,
    prsError: prsQuery.error,
    prId,
    view,
    viewLoading: viewQuery.loading,
    viewError: viewQuery.error,
    refreshing,
    refetchList: prsQuery.refetch,
    refetchView: viewQuery.refetch,
    addPr,
    refreshPr,
    closePr,
  }
}
