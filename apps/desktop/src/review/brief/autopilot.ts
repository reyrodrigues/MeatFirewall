import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { Brief, BriefsState, BriefStep, CoreClient, DiffChunk, FileRow } from "@meatfirewall/shared"
import {
  computeChunkDurationsMs,
  computeFileDurationMs,
  distributeStepDurationsMs,
  type AutopilotConfig,
} from "./timing.ts"

export const AUTOPILOT_TICK_MS = 250
/** A longer gap between ticks means the machine slept or the timer was suspended: it is not counted. */
const MAX_TICK_GAP_MS = 2_000

/** What the diff pane has on screen. Autopilot only runs, and only marks, what this says is shown. */
export interface ShownDiff {
  path: string
  /** For a large file, the chunk on screen. */
  chunkIndex?: number
  /** The `diffHash` that `files.diff` returned for what is on screen. */
  diffHash: string
  /** False while the diff is loading or cannot be shown. */
  ready: boolean
}

export type AutopilotStatus = "idle" | "playing" | "paused" | "waiting"

export type AutopilotPauseReason =
  | "manual"
  | "chat"
  | "change-request"
  | "submit"
  | "model-picker"
  | "waiting-brief"
  | "waiting-diff"
  | "hidden"

export interface AutopilotExternalPauses {
  chat?: boolean
  changeRequest?: boolean
  submit?: boolean
  modelPicker?: boolean
}

export interface AutopilotState {
  status: AutopilotStatus
  /** Whether autopilot intends to run (true even when temporarily paused by an external modal or waiting for a brief). */
  running: boolean
  /** Active reasons keeping autopilot from ticking. */
  pausedBy: AutopilotPauseReason[]
  currentPath: string | null
  currentFileIndex: number
  reviewableCount: number
  currentChunkIndex: number | undefined
  chunkCount: number
  stepIndex: number
  stepCount: number
  stepElapsedMs: number
  stepDurationMs: number
  fileElapsedMs: number
  fileDurationMs: number
  /** 0..1 progress through the current step. */
  stepProgress: number
  /** 0..1 progress through the current file (or chunk). */
  fileProgress: number
  /** Remaining ms in the current file (or chunk). */
  remainingMs: number
  currentStep: BriefStep | null
}

/** Returns true when a file is reviewed or has a verdict, and has not changed since that verdict. */
export function isFileReviewedForAutopilot(file: Pick<FileRow, "reviewed" | "verdict" | "verdictStale">): boolean {
  return !file.verdictStale && (file.reviewed || file.verdict !== null)
}

/**
 * Finds the next walkable file not yet reviewed after `afterIndex`, wrapping around to the top.
 * Returns `null` when every reviewable file has been reviewed.
 */
export function findNextUnreviewedFile(
  reviewable: readonly FileRow[],
  afterIndex: number,
  isDone: (file: FileRow) => boolean,
): FileRow | null {
  const n = reviewable.length
  if (n === 0) return null
  for (let offset = 1; offset <= n; offset++) {
    const idx = (afterIndex + offset + n) % n
    const candidate = reviewable[idx]!
    if (!isDone(candidate)) return candidate
  }
  return null
}

/**
 * Returns the ordered list of files autopilot may visit:
 * - Follows `order` (least severe first).
 * - Never includes `lowTouch` or `pureRename` files (§5.2), or files with no diff to show:
 *   those need the person's verdict.
 */
export function getReviewableFiles(files: readonly FileRow[], order: readonly string[]): FileRow[] {
  const walkable = (f: FileRow) => !f.lowTouch && !f.pureRename && f.hasDiff
  const byPath = new Map<string, FileRow>()
  for (const f of files) {
    if (walkable(f)) byPath.set(f.path, f)
  }
  const result: FileRow[] = []
  const seen = new Set<string>()
  for (const path of order) {
    const f = byPath.get(path)
    if (f && !seen.has(path)) {
      seen.add(path)
      result.push(f)
    }
  }
  for (const f of files) {
    if (walkable(f) && !seen.has(f.path)) {
      seen.add(f.path)
      result.push(f)
    }
  }
  return result
}

export interface UseAutopilotOptions {
  core: CoreClient
  prId: string | null
  files: readonly FileRow[]
  order: readonly string[]
  /** Restored from `PRRecord.autopilotPath` so position survives restart (§6 #14). */
  initialPath?: string | null
  /** Controlled active file path (if the parent owns selection). */
  activePath?: string | null
  /** Controlled active chunk index for a large file. */
  activeChunkIndex?: number
  /** Active brief (file brief, or active chunk brief for a large file). */
  currentBrief?: Brief | null
  /** Overall brief job status for the PR (used to detect pending briefs). */
  briefsStatus?: BriefsState["status"]
  /** Explicitly marks the current brief (e.g. chunk brief) as loading/pending. */
  briefPending?: boolean
  /** What the diff pane is showing. Without it autopilot waits and marks nothing. */
  shown?: ShownDiff | null
  /** Set when the active chunk brief failed: autopilot goes on without steps. */
  chunkBriefError?: string | null
  /** Diff chunks for the current file when it is large. */
  chunks?: readonly DiffChunk[]
  /** User timing settings from `Settings.autopilot`. */
  config?: Partial<AutopilotConfig>
  /** External conditions that automatically pause autopilot (§5.2). */
  pausedBy?: AutopilotExternalPauses
  /** Start playing immediately on mount (default: false). */
  autoStart?: boolean
  onSelectFile?: (path: string) => void
  onSelectChunk?: (path: string, chunkIndex: number) => void
  onSelectStep?: (stepIndex: number, step: BriefStep) => void
  /** Autopilot has no file left to walk. `path` is the one it ended on. */
  onFinished?: (path: string) => void
}

export interface AutopilotClock {
  subscribe: (listener: () => void) => () => void
  getElapsedMs: () => number
}

export interface UseAutopilotResult {
  state: AutopilotState
  /** Subscribable 4 Hz elapsed-tick store consumed by `AutopilotBar` so parent trees stay idle between step transitions. */
  clock: AutopilotClock
  play: () => void
  pause: (reason?: AutopilotPauseReason) => void
  toggle: () => void
  nextStep: () => void
  prevStep: () => void
  restartFile: () => void
  selectStep: (index: number) => void
  selectFile: (path: string, chunkIndex?: number) => void
}

function initialFileFor(
  reviewable: readonly FileRow[],
  activePath: string | null | undefined,
  initialPath: string | null | undefined,
): FileRow | null {
  if (reviewable.length === 0) return null
  if (activePath) {
    const found = reviewable.find((f) => f.path === activePath)
    if (found) return found
  }
  if (initialPath) {
    const found = reviewable.find((f) => f.path === initialPath)
    if (found) return found
  }
  return reviewable[0] ?? null
}

function firstOpenChunk(file: FileRow): number {
  const done = new Set(file.progress?.reviewed ?? [])
  const total = file.progress?.total ?? 0
  for (let i = 0; i < total; i++) if (!done.has(i)) return i
  return 0
}

function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    (changed) => {
      document.addEventListener("visibilitychange", changed)
      return () => document.removeEventListener("visibilitychange", changed)
    },
    () => document.visibilityState !== "hidden",
    () => true,
  )
}

function initialChunkFor(file: FileRow | null, activeChunkIndex?: number): number | undefined {
  if (!file || !file.large) return undefined
  if (activeChunkIndex !== undefined && activeChunkIndex >= 0) return activeChunkIndex
  if (file.progress && file.progress.current >= 0) return file.progress.current
  return 0
}

export function useAutopilot(options: UseAutopilotOptions): UseAutopilotResult {
  const {
    core,
    prId,
    files,
    order,
    initialPath,
    activePath,
    activeChunkIndex,
    currentBrief,
    briefsStatus,
    briefPending: explicitBriefPending,
    shown,
    chunkBriefError,
    chunks = [],
    config,
    pausedBy: externalPauses,
    autoStart = false,
    onSelectFile,
    onSelectChunk,
    onSelectStep,
    onFinished,
  } = options

  const reviewable = useMemo(() => getReviewableFiles(files, order), [files, order])
  const visible = useDocumentVisible()

  const [running, setRunning] = useState(autoStart)
  const [manualPauseReason, setManualPauseReason] = useState<AutopilotPauseReason>("manual")
  const [internalPath, setInternalPath] = useState<string | null>(
    () => initialFileFor(reviewable, activePath, initialPath)?.path ?? null,
  )
  const [internalChunkIndex, setInternalChunkIndex] = useState<number | undefined>(() =>
    initialChunkFor(initialFileFor(reviewable, activePath, initialPath), activeChunkIndex),
  )
  const [stepIndex, setStepIndex] = useState(0)
  /** True after autopilot finished the last unreviewed file, until something else is selected. */
  const [finished, setFinished] = useState(false)
  /** The PR the position above belongs to. */
  const [ownerPr, setOwnerPr] = useState(prId)
  const elapsedRef = useRef(0)
  const clockListenersRef = useRef<Set<() => void>>(new Set())
  const emitClock = useCallback(() => {
    for (const listener of clockListenersRef.current) listener()
  }, [])
  const [clock] = useState<AutopilotClock>(() => ({
    subscribe(listener) {
      clockListenersRef.current.add(listener)
      return () => {
        clockListenersRef.current.delete(listener)
      }
    },
    getElapsedMs: () => elapsedRef.current,
  }))
  /** Files finished here, as `path\0diffHash`, until the core's rows say so too. */
  const locallyReviewedRef = useRef<Set<string>>(new Set())
  /** Steps the timer ran on, or the person moved past with Next, per file (or chunk) and diff. */
  const visitedRef = useRef<Map<string, Set<number>>>(new Map())
  const doneUnitsRef = useRef<Set<string>>(new Set())
  const announcedRef = useRef<string | null>(null)
  /** Started with every file reviewed: it goes on down the list, to its end. */
  const replayRef = useRef(false)

  const resetElapsed = useCallback(() => {
    if (elapsedRef.current === 0) return
    elapsedRef.current = 0
    emitClock()
  }, [emitClock])

  const isFileDone = useCallback(
    (file: FileRow) => isFileReviewedForAutopilot(file) || locallyReviewedRef.current.has(`${file.path}\0${file.diffHash}`),
    [],
  )

  // Keep latest callbacks in refs so timers never capture stale closures.
  const callbacksRef = useRef({ onSelectFile, onSelectChunk, onSelectStep, onFinished })
  callbacksRef.current = { onSelectFile, onSelectChunk, onSelectStep, onFinished }

  // The file and chunk the person has open. `shown` stands in when the host does not control selection.
  const followPath = activePath ?? shown?.path
  const followChunk = activeChunkIndex ?? (shown && shown.path === internalPath ? shown.chunkIndex : undefined)
  const prevFollowPathRef = useRef(followPath)
  const prevFollowChunkRef = useRef(followChunk)

  // A new PR starts clean and stopped. This comes first: the new file list may still be empty.
  useEffect(() => {
    if (ownerPr === prId) return
    setOwnerPr(prId)
    locallyReviewedRef.current = new Set()
    visitedRef.current = new Map()
    doneUnitsRef.current = new Set()
    announcedRef.current = null
    prevFollowPathRef.current = followPath
    prevFollowChunkRef.current = undefined
    setRunning(false)
    setManualPauseReason("manual")
    setFinished(false)
    const target = initialFileFor(reviewable, activePath, initialPath)
    setInternalPath(target?.path ?? null)
    setInternalChunkIndex(initialChunkFor(target, activeChunkIndex))
    setStepIndex(0)
    resetElapsed()
  }, [prId, ownerPr, reviewable, followPath, activePath, initialPath, activeChunkIndex, resetElapsed])

  // If current path is not set or no longer in reviewable (e.g. files just loaded), pick initialPath or first.
  useEffect(() => {
    if (ownerPr !== prId) return
    if (internalPath && reviewable.some((f) => f.path === internalPath)) return
    const target = initialFileFor(reviewable, activePath, initialPath)
    if ((target?.path ?? null) === internalPath) return
    setInternalPath(target?.path ?? null)
    setInternalChunkIndex(initialChunkFor(target, activeChunkIndex))
    setStepIndex(0)
    resetElapsed()
  }, [prId, ownerPr, reviewable, activePath, initialPath, activeChunkIndex, internalPath, resetElapsed])

  // Follow the person only when what they have open changes (never fight internal navigation).
  useEffect(() => {
    const previous = prevFollowPathRef.current
    if (followPath === previous) return
    prevFollowPathRef.current = followPath
    // The first thing a pane shows is not a choice the person made.
    if (!followPath || (activePath === undefined && previous === undefined)) return
    if (followPath === internalPath) return
    const target = reviewable.find((f) => f.path === followPath)
    if (!target) return
    setInternalPath(target.path)
    setInternalChunkIndex(initialChunkFor(target, activeChunkIndex ?? shown?.chunkIndex))
    setStepIndex(0)
    setFinished(false)
    resetElapsed()
  }, [followPath, activePath, activeChunkIndex, shown, internalPath, reviewable, resetElapsed])

  useEffect(() => {
    const previous = prevFollowChunkRef.current
    if (followChunk === previous) return
    prevFollowChunkRef.current = followChunk
    if (followChunk === undefined || followChunk === internalChunkIndex) return
    if (activeChunkIndex === undefined && previous === undefined) return
    setInternalChunkIndex(followChunk)
    setStepIndex(0)
    resetElapsed()
  }, [followChunk, activeChunkIndex, internalChunkIndex, resetElapsed])

  const currentFileIndex = useMemo(
    () => (internalPath ? reviewable.findIndex((f) => f.path === internalPath) : -1),
    [reviewable, internalPath],
  )
  const currentFile = ownerPr === prId && currentFileIndex >= 0 ? reviewable[currentFileIndex]! : null
  const isLarge = Boolean(currentFile?.large)
  const chunkCount = isLarge
    ? Math.max(chunks.length, currentFile?.progress?.total ?? 0, currentBrief?.chunkTitles?.length ?? 0)
    : 0
  const effectiveChunkIndex = isLarge ? (internalChunkIndex ?? currentFile?.progress?.current ?? 0) : undefined

  // Only a brief written for what is current counts. A chunk brief's hash is of the chunk, not the file.
  const chunkFailed = isLarge && Boolean(chunkBriefError)
  const briefMatches = Boolean(
    currentFile &&
      currentBrief &&
      currentBrief.path === currentFile.path &&
      (isLarge
        ? currentBrief.chunkIndex === effectiveChunkIndex
        : currentBrief.chunkIndex === undefined && currentBrief.diffHash === currentFile.diffHash),
  )
  const brief = briefMatches && !chunkFailed ? currentBrief! : null
  const steps = useMemo(() => brief?.steps ?? [], [brief])
  const stepCount = steps.length
  const safeStepIndex = stepCount > 0 ? Math.min(stepIndex, stepCount - 1) : 0

  const unitKey = useCallback(
    (chunk: number | undefined) =>
      currentFile ? `${currentFile.path}\0${currentFile.diffHash}\0${chunk ?? ""}` : "",
    [currentFile],
  )

  // Compute durations for the active file or chunk and its steps.
  const { fileDurationMs, stepDurations } = useMemo(() => {
    if (!currentFile) return { fileDurationMs: 0, stepDurations: [] as number[] }
    const totalChanged = currentFile.additions + currentFile.deletions

    let unitDurationMs: number
    if (isLarge && chunkCount > 0) {
      if (chunks.length > 0) {
        const chunkDurations = computeChunkDurationsMs(chunks, totalChanged, config)
        unitDurationMs = chunkDurations[effectiveChunkIndex ?? 0] ?? chunkDurations[0] ?? 20_000
      } else {
        const totalLargeMs = computeFileDurationMs(totalChanged, config, chunkCount)
        unitDurationMs = Math.round(totalLargeMs / chunkCount)
      }
    } else {
      unitDurationMs = computeFileDurationMs(totalChanged, config)
    }

    if (steps.length === 0) {
      return { fileDurationMs: unitDurationMs, stepDurations: [unitDurationMs] }
    }
    return {
      fileDurationMs: unitDurationMs,
      stepDurations: distributeStepDurationsMs(steps, unitDurationMs),
    }
  }, [currentFile, isLarge, chunkCount, chunks, effectiveChunkIndex, config, steps])

  const currentStepDurationMs = stepDurations[safeStepIndex] ?? fileDurationMs
  const elapsedPriorStepsMs = useMemo(() => {
    let sum = 0
    for (let i = 0; i < safeStepIndex; i++) sum += stepDurations[i] ?? 0
    return sum
  }, [stepDurations, safeStepIndex])

  // No brief for this diff yet and the job hasn't failed -> wait cleanly before advancing.
  const isBriefPending = Boolean(
    currentFile && !chunkFailed && (explicitBriefPending || (!brief && briefsStatus !== "error")),
  )

  const isOnScreen = Boolean(
    currentFile &&
      shown?.ready &&
      shown.path === currentFile.path &&
      shown.diffHash === currentFile.diffHash &&
      (!isLarge || (chunkCount > 0 && shown.chunkIndex === effectiveChunkIndex)),
  )

  const externallyPaused = Boolean(
    externalPauses?.chat || externalPauses?.changeRequest || externalPauses?.submit || externalPauses?.modelPicker,
  )

  // Collect active pause reasons.
  const activePauseReasons = useMemo<AutopilotPauseReason[]>(() => {
    const reasons: AutopilotPauseReason[] = []
    if (externalPauses?.chat) reasons.push("chat")
    if (externalPauses?.changeRequest) reasons.push("change-request")
    if (externalPauses?.submit) reasons.push("submit")
    if (externalPauses?.modelPicker) reasons.push("model-picker")
    if (!running) {
      if (!reasons.includes(manualPauseReason)) reasons.push(manualPauseReason)
    } else if (!visible) {
      reasons.push("hidden")
    } else if (reasons.length === 0) {
      if (!isOnScreen) reasons.push("waiting-diff")
      if (isBriefPending) reasons.push("waiting-brief")
    }
    return reasons
  }, [externalPauses, running, manualPauseReason, visible, isOnScreen, isBriefPending])

  const allDone = finished && reviewable.every(isFileDone)
  const status: AutopilotStatus = !currentFile || (!running && allDone)
    ? "idle"
    : !running || externallyPaused || !visible
      ? "paused"
      : !isOnScreen || isBriefPending
        ? "waiting"
        : "playing"

  // A row the core reports as reviewed needs no local memory: its answer wins from now on.
  useEffect(() => {
    for (const f of reviewable) {
      if (f.reviewed && !f.verdictStale) locallyReviewedRef.current.delete(`${f.path}\0${f.diffHash}`)
    }
  }, [reviewable])

  const recordVisit = useCallback(() => {
    if (!currentFile || !isOnScreen || !visible || isBriefPending) return
    const key = unitKey(effectiveChunkIndex)
    const seen = visitedRef.current.get(key) ?? new Set<number>()
    visitedRef.current.set(key, seen.add(safeStepIndex))
    for (let i = 0; i < Math.max(1, stepCount); i++) if (!seen.has(i)) return
    doneUnitsRef.current.add(key)
  }, [currentFile, isOnScreen, visible, isBriefPending, unitKey, effectiveChunkIndex, safeStepIndex, stepCount])

  // A new diff for the same file starts again from its first step.
  const prevDiffRef = useRef({ path: currentFile?.path, diffHash: currentFile?.diffHash })
  useEffect(() => {
    const previous = prevDiffRef.current
    prevDiffRef.current = { path: currentFile?.path, diffHash: currentFile?.diffHash }
    if (previous.path !== currentFile?.path || previous.diffHash === currentFile?.diffHash) return
    setStepIndex(0)
    resetElapsed()
  }, [currentFile?.path, currentFile?.diffHash, resetElapsed])

  const announce = useCallback(
    (index: number, step: BriefStep) => {
      announcedRef.current = unitKey(effectiveChunkIndex)
      callbacksRef.current.onSelectStep?.(index, step)
    },
    [unitKey, effectiveChunkIndex],
  )

  // Announce the step on screen when autopilot reaches a new file or chunk.
  useEffect(() => {
    if (status !== "playing" || announcedRef.current === unitKey(effectiveChunkIndex)) return
    const step = steps[safeStepIndex]
    if (step) announce(safeStepIndex, step)
  }, [status, unitKey, effectiveChunkIndex, steps, safeStepIndex, announce])

  // One write at a time, so a slow earlier write never moves the resume point back.
  const writesRef = useRef<Promise<unknown> | null>(null)
  const persist = useCallback((write: () => Promise<unknown>) => {
    // A failed write is not fatal: the UI keeps navigating.
    const next: Promise<unknown> = (writesRef.current ? writesRef.current.then(write) : write())
      .catch(() => {})
      .then(() => {
        if (writesRef.current === next) writesRef.current = null
      })
    writesRef.current = next
  }, [])

  const persistFocus = useCallback(
    (path: string, chunkIdx?: number, markReviewed?: number) => {
      if (!prId) return
      persist(() =>
        core.call("files.focus", {
          prId,
          path,
          ...(chunkIdx !== undefined ? { chunkIndex: chunkIdx } : {}),
          ...(markReviewed !== undefined ? { markReviewed } : {}),
        }),
      )
    },
    [core, prId, persist],
  )

  const persistFileReviewed = useCallback(
    (path: string) => {
      if (!prId) return
      persist(() => core.call("files.setReviewed", { prId, path, reviewed: true }))
    },
    [core, prId, persist],
  )

  const goToFile = useCallback(
    (file: FileRow, chunkIdx?: number, markPrevChunk?: { path: string; chunk: number }) => {
      const targetChunk = file.large ? (chunkIdx ?? file.progress?.current ?? 0) : undefined
      announcedRef.current = null
      setFinished(false)
      setInternalPath(file.path)
      setInternalChunkIndex(targetChunk)
      setStepIndex(0)
      resetElapsed()
      if (markPrevChunk && markPrevChunk.path === file.path) {
        persistFocus(file.path, targetChunk, markPrevChunk.chunk)
      } else {
        if (markPrevChunk) persistFocus(markPrevChunk.path, undefined, markPrevChunk.chunk)
        persistFocus(file.path, targetChunk)
      }
      callbacksRef.current.onSelectFile?.(file.path)
      if (targetChunk !== undefined) {
        callbacksRef.current.onSelectChunk?.(file.path, targetChunk)
      }
    },
    [persistFocus, resetElapsed],
  )

  const goToStep = useCallback(
    (index: number) => {
      setStepIndex(index)
      resetElapsed()
      const step = steps[index]
      if (step) announce(index, step)
    },
    [steps, announce, resetElapsed],
  )

  const goToChunk = useCallback(
    (path: string, chunk: number, markReviewed?: number) => {
      announcedRef.current = null
      setInternalChunkIndex(chunk)
      setStepIndex(0)
      resetElapsed()
      persistFocus(path, chunk, markReviewed)
      callbacksRef.current.onSelectChunk?.(path, chunk)
    },
    [persistFocus, resetElapsed],
  )

  /** `timedOut`: the step's time ran out on screen. Otherwise the person skipped on. */
  const advance = useCallback(
    (timedOut = false) => {
      if (!currentFile || reviewable.length === 0) return
      recordVisit()
      const unit = unitKey(effectiveChunkIndex)
      const seen = visitedRef.current.get(unit)

      // 1. Next step within current brief, or one that was jumped over.
      if (stepCount > 0 && safeStepIndex + 1 < stepCount) return goToStep(safeStepIndex + 1)
      if (timedOut) {
        const missed = steps.findIndex((_, i) => !seen?.has(i))
        if (missed >= 0) return goToStep(missed)
      }

      // 2. Next chunk within current large file, or one that was jumped over.
      const chunkDone = (i: number) =>
        Boolean(currentFile.progress?.reviewed.includes(i)) || doneUnitsRef.current.has(unitKey(i))
      let markLast: { path: string; chunk: number } | undefined
      if (effectiveChunkIndex !== undefined && chunkCount > 0) {
        const mark = doneUnitsRef.current.has(unit) ? effectiveChunkIndex : undefined
        const open = Array.from({ length: chunkCount }, (_, i) => i).filter((i) => i !== effectiveChunkIndex && !chunkDone(i))
        // On its own, autopilot goes to what is still to be seen. Next, and a replay, go in order.
        const next =
          timedOut && open.length > 0
            ? (open.find((i) => i > effectiveChunkIndex) ?? open[0])
            : effectiveChunkIndex + 1 < chunkCount && (!timedOut || isFileDone(currentFile))
              ? effectiveChunkIndex + 1
              : undefined
        if (next !== undefined) return goToChunk(currentFile.path, next, mark)
        if (mark !== undefined) markLast = { path: currentFile.path, chunk: mark }
      }

      // 3. Finishing the file: mark it reviewed (plugin finishFile parity), then jump to the next unreviewed one.
      if (timedOut) {
        const allSeen = isLarge
          ? Array.from({ length: chunkCount }, (_, i) => i).every(chunkDone)
          : doneUnitsRef.current.has(unit)
        if (allSeen) {
          locallyReviewedRef.current.add(`${currentFile.path}\0${currentFile.diffHash}`)
          persistFileReviewed(currentFile.path)
        }
        if (markLast) persistFocus(markLast.path, undefined, markLast.chunk)

        const nextUnreviewed = findNextUnreviewedFile(reviewable, currentFileIndex, isFileDone)
        const nextReplayed = replayRef.current && !nextUnreviewed ? reviewable[currentFileIndex + 1] : undefined
        if (nextReplayed) return goToFile(nextReplayed, nextReplayed.large ? 0 : undefined)
        if (!nextUnreviewed) {
          callbacksRef.current.onFinished?.(currentFile.path)
          setRunning(false)
          setFinished(true)
          resetElapsed()
          return
        }
        return goToFile(nextUnreviewed, nextUnreviewed.large ? firstOpenChunk(nextUnreviewed) : undefined)
      }

      // Manual skip: prefer next unreviewed file, falling back to wrapping to the next reviewable file.
      const nextTarget =
        findNextUnreviewedFile(reviewable, currentFileIndex, isFileDone) ??
        reviewable[(currentFileIndex + 1) % reviewable.length]!
      goToFile(nextTarget, nextTarget.large ? firstOpenChunk(nextTarget) : undefined, markLast)
    },
    [
      currentFile,
      reviewable,
      recordVisit,
      unitKey,
      stepCount,
      safeStepIndex,
      steps,
      isLarge,
      chunkCount,
      effectiveChunkIndex,
      currentFileIndex,
      isFileDone,
      persistFocus,
      persistFileReviewed,
      goToStep,
      goToChunk,
      goToFile,
      resetElapsed,
    ],
  )

  const retreat = useCallback(() => {
    if (!currentFile || reviewable.length === 0) return

    // 1. Previous step within current brief.
    if (stepCount > 0 && safeStepIndex > 0) return goToStep(safeStepIndex - 1)

    // 2. Previous chunk within current large file.
    if (isLarge && effectiveChunkIndex !== undefined && effectiveChunkIndex > 0) {
      return goToChunk(currentFile.path, effectiveChunkIndex - 1)
    }

    // 3. Previous reviewable file (wraps to bottom from index 0).
    const prevFileIndex = (currentFileIndex - 1 + reviewable.length) % reviewable.length
    goToFile(reviewable[prevFileIndex]!)
  }, [currentFile, reviewable, stepCount, safeStepIndex, isLarge, effectiveChunkIndex, currentFileIndex, goToStep, goToChunk, goToFile])

  // Keep latest advance/duration in a ref for the interval tick.
  const tickRef = useRef({ advance, recordVisit, currentStepDurationMs })
  tickRef.current = { advance, recordVisit, currentStepDurationMs }

  useEffect(() => {
    if (status !== "playing") return
    let last = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      const passed = now - last
      last = now
      if (document.visibilityState === "hidden" || passed <= 0 || passed > MAX_TICK_GAP_MS) return
      tickRef.current.recordVisit()
      const next = elapsedRef.current + passed
      if (next >= tickRef.current.currentStepDurationMs && tickRef.current.currentStepDurationMs > 0) {
        elapsedRef.current = 0
        emitClock()
        tickRef.current.advance(true)
      } else {
        elapsedRef.current = next
        emitClock()
      }
    }, AUTOPILOT_TICK_MS)
    return () => clearInterval(timer)
  }, [status, emitClock])

  const play = useCallback(() => {
    setRunning(true)
    setManualPauseReason("manual")
    replayRef.current = reviewable.every(isFileDone)
    // After finishing, move on to whatever has turned up since.
    if (finished && currentFile && isFileDone(currentFile)) {
      const next = findNextUnreviewedFile(reviewable, currentFileIndex, isFileDone)
      if (next) return goToFile(next, next.large ? firstOpenChunk(next) : undefined)
    }
    setFinished(false)
    // Bring autopilot's place back on screen if something else was opened meanwhile.
    if (currentFile && !isOnScreen) {
      callbacksRef.current.onSelectFile?.(currentFile.path)
      if (effectiveChunkIndex !== undefined) callbacksRef.current.onSelectChunk?.(currentFile.path, effectiveChunkIndex)
    }
  }, [finished, currentFile, isFileDone, reviewable, currentFileIndex, goToFile, isOnScreen, effectiveChunkIndex])

  const pause = useCallback((reason: AutopilotPauseReason = "manual") => {
    setRunning(false)
    setManualPauseReason(reason)
  }, [])

  const toggle = useCallback(() => {
    if (running) pause("manual")
    else play()
  }, [running, pause, play])

  const restartFile = useCallback(() => goToStep(0), [goToStep])

  const selectStep = useCallback(
    (index: number) => {
      if (steps.length === 0) return
      goToStep(Math.max(0, Math.min(index, steps.length - 1)))
    },
    [steps, goToStep],
  )

  const selectFile = useCallback(
    (path: string, chunkIdx?: number) => {
      const target = reviewable.find((f) => f.path === path)
      if (!target) return
      goToFile(target, chunkIdx)
    },
    [reviewable, goToFile],
  )

  const manualNextStep = useCallback(() => advance(false), [advance])

  const currentPath = currentFile?.path ?? null
  const currentStep = steps[safeStepIndex] ?? null
  const reviewableCount = reviewable.length

  const state = useMemo<AutopilotState>(() => {
    const stepElapsed = () => Math.min(elapsedRef.current, currentStepDurationMs)
    const fileElapsed = () => Math.min(fileDurationMs, elapsedPriorStepsMs + stepElapsed())
    return {
      status,
      running,
      pausedBy: activePauseReasons,
      currentPath,
      currentFileIndex,
      reviewableCount,
      currentChunkIndex: effectiveChunkIndex,
      chunkCount,
      stepIndex: safeStepIndex,
      stepCount,
      stepDurationMs: currentStepDurationMs,
      fileDurationMs,
      currentStep,
      get stepElapsedMs() {
        return stepElapsed()
      },
      get fileElapsedMs() {
        return fileElapsed()
      },
      get remainingMs() {
        return Math.max(0, fileDurationMs - fileElapsed())
      },
      get stepProgress() {
        return currentStepDurationMs > 0 ? stepElapsed() / currentStepDurationMs : 0
      },
      get fileProgress() {
        return fileDurationMs > 0 ? fileElapsed() / fileDurationMs : 0
      },
    }
  }, [
    status,
    running,
    activePauseReasons,
    currentPath,
    currentFileIndex,
    reviewableCount,
    effectiveChunkIndex,
    chunkCount,
    safeStepIndex,
    stepCount,
    currentStepDurationMs,
    fileDurationMs,
    elapsedPriorStepsMs,
    currentStep,
  ])

  return {
    state,
    clock,
    play,
    pause,
    toggle,
    nextStep: manualNextStep,
    prevStep: retreat,
    restartFile,
    selectStep,
    selectFile,
  }
}
