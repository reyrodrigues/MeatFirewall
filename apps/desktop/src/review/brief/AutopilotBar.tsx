import { memo, useRef, useSyncExternalStore } from "react"
import { cx } from "../../components/index.ts"
import type { AutopilotClock, AutopilotPauseReason, AutopilotState } from "./autopilot.ts"
import { formatCountdown } from "./timing.ts"
import "./brief.css"

const NOOP_SUBSCRIBE = () => () => {}
const ZERO = () => 0

export interface AutopilotBarProps {
  state: AutopilotState
  /** Subscribable 4 Hz tick store from `useAutopilot().clock`. */
  clock?: AutopilotClock
  onToggle: () => void
  onPrev: () => void
  onNext: () => void
  onRestart: () => void
  className?: string
}

/** Leaves room around the time, also from ten minutes up. */
const RING_SIZE = 44
const RING_RADIUS = 20.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

const PAUSE_LABELS: Record<AutopilotPauseReason, string> = {
  manual: "Paused",
  chat: "Paused for the chat",
  "change-request": "Paused while you decide",
  submit: "Paused before sending",
  "model-picker": "Paused while a list is open",
  "waiting-brief": "Waiting for the brief",
  "waiting-diff": "Waiting for the diff",
  hidden: "Paused while hidden",
}

function statusHeading(state: AutopilotState): string {
  if (state.status === "idle") return "Autopilot · No files"
  if (state.status === "waiting") return `Autopilot · ${PAUSE_LABELS[state.pausedBy[0] ?? "waiting-brief"]}`
  if (state.status === "paused") {
    const primary = state.pausedBy[0] ?? "manual"
    return PAUSE_LABELS[primary]
  }
  const parts = ["Autopilot"]
  if (state.currentChunkIndex !== undefined && state.chunkCount > 0) {
    parts.push(`Chunk ${state.currentChunkIndex + 1} of ${state.chunkCount}`)
  }
  if (state.stepCount > 0) {
    parts.push(`Step ${state.stepIndex + 1} of ${state.stepCount}`)
  }
  return parts.join(" · ")
}

function statusSubtitle(state: AutopilotState): string {
  if (state.status === "idle") return "Nothing left to review"
  if (state.status === "waiting") {
    const path = state.currentPath ?? "the file"
    return state.pausedBy[0] === "waiting-diff" ? `Waiting for ${path} on screen…` : `Briefing ${path}…`
  }
  if (state.currentStep?.title) return state.currentStep.title
  return state.currentPath ?? "Ready"
}

const OFFER = "Scrolls you through the changes"

export const AutopilotBar = memo(function AutopilotBar({
  state,
  clock,
  onToggle,
  onPrev,
  onNext,
  onRestart,
  className,
}: AutopilotBarProps) {
  // Re-renders only this bar on 250 ms ticks; getters on `state` read live elapsed ms.
  useSyncExternalStore(clock?.subscribe ?? NOOP_SUBSCRIBE, clock?.getElapsedMs ?? ZERO, clock?.getElapsedMs ?? ZERO)

  // Until it is started once, a countdown that does not count only raises questions.
  const started = useRef(false)
  if (state.running) started.current = true
  const fresh = !started.current && state.status !== "idle"
  // Why it cannot start, such as a question half typed, matters more.
  const offer = fresh && (state.pausedBy[0] ?? "manual") === "manual"
  const isWaiting = state.status === "waiting"
  // Waiting resumes by itself, so the button still offers to pause.
  const isPlaying = state.status === "playing" || (isWaiting && state.running)
  const isIdle = state.status === "idle"
  const fileProgress = state.fileProgress
  const progressPct = Math.round(fileProgress * 100)
  const dashOffset = RING_CIRCUMFERENCE * (1 - fileProgress)
  const isChunked = state.currentChunkIndex !== undefined && state.chunkCount > 0

  return (
    <div
      className={cx("mfb-autopilot", isWaiting && "mfb-autopilot--waiting", className)}
      role="region"
      aria-label="Autopilot controls"
    >
      <button
        type="button"
        className="mfb-autopilot__btn"
        title={isChunked ? "Previous step or chunk" : "Previous step"}
        aria-label="Previous step"
        disabled={isIdle}
        onClick={onPrev}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M6 5h2v14H6zM20 5v14l-10-7z" />
        </svg>
      </button>

      <button
        type="button"
        className="mfb-autopilot__btn mfb-autopilot__btn--play"
        title={isPlaying ? "Pause autopilot" : "Play autopilot: it goes through the steps and files for you, with time to read each. It decides nothing."}
        aria-label={isPlaying ? "Pause autopilot" : "Play autopilot"}
        aria-pressed={isPlaying}
        disabled={isIdle}
        onClick={onToggle}
      >
        {isPlaying ? (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M7 5h4v14H7zM13 5h4v14h-4z" />
          </svg>
        ) : (
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M7 5v14l11-7z" />
          </svg>
        )}
      </button>

      {!fresh && <button
        type="button"
        className="mfb-autopilot__btn"
        title={isChunked ? "Restart chunk" : "Restart file"}
        aria-label={isChunked ? "Restart chunk" : "Restart file"}
        disabled={isIdle}
        onClick={onRestart}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5" />
        </svg>
      </button>}

      <button
        type="button"
        className="mfb-autopilot__btn"
        title={isChunked ? "Next step or chunk" : "Next step"}
        aria-label="Next step"
        disabled={isIdle}
        onClick={onNext}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M16 5h2v14h-2zM4 5v14l10-7z" />
        </svg>
      </button>

      <span className="mfb-autopilot__divider" aria-hidden="true" />

      <div className="mfb-autopilot__label">
        <span className="mfb-autopilot__k">{offer ? "Autopilot" : statusHeading(state)}</span>
        <span className="mfb-autopilot__v" title={offer ? OFFER : statusSubtitle(state)}>
          {offer ? OFFER : statusSubtitle(state)}
        </span>
      </div>

      {!fresh && <div
        className="mfb-autopilot__ring"
        title="Until the next file. You set the pace in Settings, under Review."
        role="progressbar"
        aria-label="Autopilot progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progressPct}
      >
        <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true">
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke="#2f2d2a"
            strokeWidth="2.5"
          />
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke={isWaiting ? "var(--yellow)" : "var(--accent)"}
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE.toFixed(1)}
            strokeDashoffset={dashOffset.toFixed(1)}
          />
        </svg>
        <span className="mfb-autopilot__time">{formatCountdown(state.remainingMs)}</span>
      </div>}
    </div>
  )
})
