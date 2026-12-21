import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { Brief, BriefsState, BriefStep, CoreClient, DiffChunk, FileRow } from "@meatfirewall/shared"
import {
  computeChunkDurationsMs,
  computeFileDurationMs,
  distributeStepDurationsMs,
  type AutopilotConfig,
} from "./timing.ts"

export const AUTOPILOT_TICK_MS = 250

export type AutopilotStatus = "idle" | "playing" | "paused" | "waiting"

export type AutopilotPauseReason =
  | "manual"
  | "chat"
  | "change-request"
  | "submit"
  | "model-picker"
  | "waiting-brief"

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

/** Returns true when a file is already reviewed or has a fresh (non-stale) verdict. */
export function isFileReviewedForAutopilot(file: Pick<FileRow, "reviewed" | "verdict" | "verdictStale">): boolean {
  return file.reviewed || (file.verdict !== null && !file.verdictStale)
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
 * - Never includes `lowTouch` or `pureRename` files (§5.2).
 */
export function getReviewableFiles(files: readonly FileRow[], order: readonly string[]): FileRow[] {
  const byPath = new Map<string, FileRow>()
  for (const f of files) {
    if (!f.lowTouch && !f.pureRename) byPath.set(f.path, f)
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
    if (!f.lowTouch && !f.pureRename && !seen.has(f.path)) {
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
}

export interface UseAutopilotResult {
  state: AutopilotState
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
    chunks = [],
    config,
    pausedBy: externalPauses,
    autoStart = false,
    onSelectFile,
    onSelectChunk,
    onSelectStep,
  } = options

  const reviewable = useMemo(() => getReviewableFiles(files, order), [files, order])

  const [running, setRunning] = useState(autoStart)
  const [manualPauseReason, setManualPauseReason] = useState<AutopilotPauseReason>("manual")
  const [internalPath, setInternalPath] = useState<string | null>(
    () => initialFileFor(reviewable, activePath, initialPath)?.path ?? null,
  )
  const [internalChunkIndex, setInternalChunkIndex] = useState<number | undefined>(() =>
    initialChunkFor(initialFileFor(reviewable, activePath, initialPath), activeChunkIndex),
  )
  const [stepIndex, setStepIndex] = useState(0)
  const [stepElapsedMs, setStepElapsedMs] = useState(0)
  const [allReviewed, setAllReviewed] = useState(false)
  const elapsedRef = useRef(0)
  const locallyReviewedRef = useRef<Set<string>>(new Set())

  const resetElapsed = useCallback(() => {
    elapsedRef.current = 0
    setStepElapsedMs(0)
  }, [])

  const isFileDone = useCallback(
    (file: FileRow) => isFileReviewedForAutopilot(file) || locallyReviewedRef.current.has(file.path),
    [],
  )

  // Keep latest callbacks in refs so timers never capture stale closures.
  const callbacksRef = useRef({ onSelectFile, onSelectChunk, onSelectStep })
  callbacksRef.current = { onSelectFile, onSelectChunk, onSelectStep }

  // Sync controlled activePath / initialPath when PR or reviewable list changes.
  const prevPrIdRef = useRef(prId)
  useEffect(() => {
    const prChanged = prevPrIdRef.current !== prId
    prevPrIdRef.current = prId

    if (reviewable.length === 0) {
      setInternalPath(null)
      setInternalChunkIndex(undefined)
      setStepIndex(0)
      setStepElapsedMs(0)
      return
    }

    if (prChanged) {
      locallyReviewedRef.current = new Set()
      setAllReviewed(false)
      const target = initialFileFor(reviewable, activePath, initialPath)
      setInternalPath(target?.path ?? null)
      setInternalChunkIndex(initialChunkFor(target, activeChunkIndex))
      setStepIndex(0)
      resetElapsed()
      return
    }

    // If current path is not set or no longer in reviewable (e.g. files just loaded), pick initialPath or first.
    if (!internalPath || !reviewable.some((f) => f.path === internalPath)) {
      const target = initialFileFor(reviewable, activePath, initialPath)
      setInternalPath(target?.path ?? null)
      setInternalChunkIndex(initialChunkFor(target, activeChunkIndex))
      setStepIndex(0)
      resetElapsed()
    }
  }, [prId, reviewable, activePath, initialPath, activeChunkIndex, internalPath, resetElapsed])

  // Follow controlled activePath only when the prop itself changes (never fight internal navigation).
  const prevActivePathRef = useRef(activePath)
  useEffect(() => {
    if (activePath === prevActivePathRef.current) return
    prevActivePathRef.current = activePath
    if (!activePath) return
    const target = reviewable.find((f) => f.path === activePath)
    if (!target) return
    setInternalPath(target.path)
    setInternalChunkIndex(initialChunkFor(target, activeChunkIndex))
    setStepIndex(0)
    resetElapsed()
  }, [activePath, activeChunkIndex, reviewable, resetElapsed])

  // Follow controlled activeChunkIndex only when the prop itself changes.
  const prevActiveChunkRef = useRef(activeChunkIndex)
  useEffect(() => {
    if (activeChunkIndex === prevActiveChunkRef.current) return
    prevActiveChunkRef.current = activeChunkIndex
    if (activeChunkIndex === undefined) return
    setInternalChunkIndex(activeChunkIndex)
    setStepIndex(0)
    resetElapsed()
  }, [activeChunkIndex, resetElapsed])

  const currentFileIndex = useMemo(
    () => (internalPath ? reviewable.findIndex((f) => f.path === internalPath) : -1),
    [reviewable, internalPath],
  )
  const currentFile = currentFileIndex >= 0 ? reviewable[currentFileIndex]! : null
  const isLarge = Boolean(currentFile?.large)
  const chunkCount = isLarge
    ? Math.max(chunks.length, currentFile?.progress?.total ?? 0, currentBrief?.chunkTitles?.length ?? 0)
    : 0
  const effectiveChunkIndex = isLarge ? (internalChunkIndex ?? currentFile?.progress?.current ?? 0) : undefined

  const steps = currentBrief?.steps ?? []
  const stepCount = steps.length
  const safeStepIndex = stepCount > 0 ? Math.min(stepIndex, stepCount - 1) : 0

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

  // Determine whether current brief is pending.
  const isBriefPending = useMemo(() => {
    if (explicitBriefPending) return true
    if (!currentFile) return false
    if (currentBrief) return false
    // No brief yet and the job hasn't failed -> wait cleanly before advancing.
    return briefsStatus !== "error"
  }, [explicitBriefPending, currentFile, currentBrief, briefsStatus])

  // Collect active pause reasons.
  const activePauseReasons = useMemo<AutopilotPauseReason[]>(() => {
    const reasons: AutopilotPauseReason[] = []
    if (externalPauses?.chat) reasons.push("chat")
    if (externalPauses?.changeRequest) reasons.push("change-request")
    if (externalPauses?.submit) reasons.push("submit")
    if (externalPauses?.modelPicker) reasons.push("model-picker")
    if (!running) {
      if (!reasons.includes(manualPauseReason)) reasons.push(manualPauseReason)
    } else if (reasons.length === 0 && isBriefPending) {
      reasons.push("waiting-brief")
    }
    return reasons
  }, [externalPauses, running, manualPauseReason, isBriefPending])

  const status: AutopilotStatus = useMemo(() => {
    if (!currentFile || (allReviewed && !running)) return "idle"
    if (
      !running ||
      externalPauses?.chat ||
      externalPauses?.changeRequest ||
      externalPauses?.submit ||
      externalPauses?.modelPicker
    ) {
      return "paused"
    }
    if (isBriefPending) return "waiting"
    return "playing"
  }, [currentFile, allReviewed, running, externalPauses, isBriefPending])

  const persistFocus = useCallback(
    (path: string, chunkIdx?: number, markReviewed?: number) => {
      if (!prId) return
      void core
        .call("files.focus", {
          prId,
          path,
          ...(chunkIdx !== undefined ? { chunkIndex: chunkIdx } : {}),
          ...(markReviewed !== undefined ? { markReviewed } : {}),
        })
        .catch(() => {
          // Non-fatal: UI keeps navigating even if focus persistence fails transiently.
        })
    },
    [core, prId],
  )

  const persistFileReviewed = useCallback(
    (path: string) => {
      if (!prId) return
      void core
        .call("files.setReviewed", { prId, path, reviewed: true })
        .catch(() => {
          // Non-fatal: keep autopilot state consistent even if RPC fails transiently.
        })
    },
    [core, prId],
  )

  const goToFile = useCallback(
    (file: FileRow, chunkIdx?: number, markPrevChunk?: { path: string; chunk: number }) => {
      const targetChunk = file.large ? (chunkIdx ?? file.progress?.current ?? 0) : undefined
      setAllReviewed(false)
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

  const advance = useCallback(
    (markFinished = false) => {
      if (!currentFile || reviewable.length === 0) return

      // 1. Next step within current brief.
      if (stepCount > 0 && safeStepIndex + 1 < stepCount) {
        const nextIdx = safeStepIndex + 1
        setStepIndex(nextIdx)
        resetElapsed()
        const nextStep = steps[nextIdx]
        if (nextStep) callbacksRef.current.onSelectStep?.(nextIdx, nextStep)
        return
      }

      // 2. Next chunk within current large file.
      if (isLarge && chunkCount > 0 && effectiveChunkIndex !== undefined && effectiveChunkIndex + 1 < chunkCount) {
        const nextChunk = effectiveChunkIndex + 1
        setInternalChunkIndex(nextChunk)
        setStepIndex(0)
        resetElapsed()
        persistFocus(currentFile.path, nextChunk, effectiveChunkIndex)
        callbacksRef.current.onSelectChunk?.(currentFile.path, nextChunk)
        return
      }

      // 3. Finishing the file: mark reviewed on timeout (plugin finishFile parity), then jump to next unreviewed file.
      const markLast =
        isLarge && effectiveChunkIndex !== undefined
          ? { path: currentFile.path, chunk: effectiveChunkIndex }
          : undefined

      if (markFinished) {
        locallyReviewedRef.current.add(currentFile.path)
        persistFileReviewed(currentFile.path)
        if (markLast) persistFocus(markLast.path, undefined, markLast.chunk)

        const nextUnreviewed = findNextUnreviewedFile(reviewable, currentFileIndex, isFileDone)
        if (!nextUnreviewed) {
          setRunning(false)
          setAllReviewed(true)
          resetElapsed()
          return
        }
        goToFile(nextUnreviewed, nextUnreviewed.large ? 0 : undefined)
        return
      }

      // Manual skip: prefer next unreviewed file, falling back to wrapping to the next reviewable file.
      const nextTarget =
        findNextUnreviewedFile(reviewable, currentFileIndex, isFileDone) ??
        reviewable[(currentFileIndex + 1) % reviewable.length]!
      goToFile(nextTarget, nextTarget.large ? 0 : undefined, markLast)
    },
    [
      currentFile,
      reviewable,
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
      goToFile,
      resetElapsed,
    ],
  )

  const retreat = useCallback(() => {
    if (!currentFile || reviewable.length === 0) return

    // 1. Previous step within current brief.
    if (stepCount > 0 && safeStepIndex > 0) {
      const prevIdx = safeStepIndex - 1
      setStepIndex(prevIdx)
      resetElapsed()
      const prevStep = steps[prevIdx]
      if (prevStep) callbacksRef.current.onSelectStep?.(prevIdx, prevStep)
      return
    }

    // 2. Previous chunk within current large file.
    if (isLarge && effectiveChunkIndex !== undefined && effectiveChunkIndex > 0) {
      const prevChunk = effectiveChunkIndex - 1
      setInternalChunkIndex(prevChunk)
      setStepIndex(0)
      resetElapsed()
      persistFocus(currentFile.path, prevChunk)
      callbacksRef.current.onSelectChunk?.(currentFile.path, prevChunk)
      return
    }

    // 3. Previous reviewable file (wraps to bottom from index 0).
    const prevFileIndex = (currentFileIndex - 1 + reviewable.length) % reviewable.length
    const prevFile = reviewable[prevFileIndex]!
    goToFile(prevFile)
  }, [
    currentFile,
    reviewable,
    stepCount,
    safeStepIndex,
    steps,
    isLarge,
    effectiveChunkIndex,
    currentFileIndex,
    persistFocus,
    goToFile,
    resetElapsed,
  ])

  // Keep latest advance/duration in a ref for the interval tick.
  const tickRef = useRef({ advance, currentStepDurationMs })
  tickRef.current = { advance, currentStepDurationMs }

  useEffect(() => {
    if (status !== "playing") return
    const timer = setInterval(() => {
      const next = elapsedRef.current + AUTOPILOT_TICK_MS
      if (next >= tickRef.current.currentStepDurationMs && tickRef.current.currentStepDurationMs > 0) {
        elapsedRef.current = 0
        setStepElapsedMs(0)
        tickRef.current.advance(true)
      } else {
        elapsedRef.current = next
        setStepElapsedMs(next)
      }
    }, AUTOPILOT_TICK_MS)
    return () => clearInterval(timer)
  }, [status])

  const play = useCallback(() => {
    setAllReviewed(false)
    setRunning(true)
    setManualPauseReason("manual")
  }, [])

  const pause = useCallback((reason: AutopilotPauseReason = "manual") => {
    setRunning(false)
    setManualPauseReason(reason)
  }, [])

  const toggle = useCallback(() => {
    setAllReviewed(false)
    setRunning((r) => {
      if (r) setManualPauseReason("manual")
      return !r
    })
  }, [])

  const restartFile = useCallback(() => {
    setStepIndex(0)
    resetElapsed()
    const first = steps[0]
    if (first) callbacksRef.current.onSelectStep?.(0, first)
  }, [steps, resetElapsed])

  const selectStep = useCallback(
    (index: number) => {
      if (steps.length === 0) return
      const clamped = Math.max(0, Math.min(index, steps.length - 1))
      setStepIndex(clamped)
      resetElapsed()
      const step = steps[clamped]
      if (step) callbacksRef.current.onSelectStep?.(clamped, step)
    },
    [steps, resetElapsed],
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

  const clampedStepElapsed = Math.min(stepElapsedMs, currentStepDurationMs)
  const fileElapsedMs = Math.min(fileDurationMs, elapsedPriorStepsMs + clampedStepElapsed)
  const remainingMs = Math.max(0, fileDurationMs - fileElapsedMs)
  const stepProgress = currentStepDurationMs > 0 ? clampedStepElapsed / currentStepDurationMs : 0
  const fileProgress = fileDurationMs > 0 ? fileElapsedMs / fileDurationMs : 0

  const state: AutopilotState = {
    status,
    running,
    pausedBy: activePauseReasons,
    currentPath: currentFile?.path ?? null,
    currentFileIndex,
    reviewableCount: reviewable.length,
    currentChunkIndex: effectiveChunkIndex,
    chunkCount,
    stepIndex: safeStepIndex,
    stepCount,
    stepElapsedMs: clampedStepElapsed,
    stepDurationMs: currentStepDurationMs,
    fileElapsedMs,
    fileDurationMs,
    stepProgress,
    fileProgress,
    remainingMs,
    currentStep: steps[safeStepIndex] ?? null,
  }

  return {
    state,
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
