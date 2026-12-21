import type { BriefStep } from "@meatfirewall/shared"
import { cx } from "../../components/index.ts"
import "./brief.css"

export interface WalkthroughStepsProps {
  steps: readonly BriefStep[]
  /** 0-based index of the currently active step. */
  activeStepIndex: number
  /** Called when the user clicks a step; the diff pane scrolls to its first row and marks its rows. */
  onSelectStep?: (stepIndex: number, step: BriefStep) => void
  className?: string
}

/**
 * Formats 0-based inclusive diff row ranges into a concise human-readable label (1-based).
 * Example: `[[0, 5], [10, 10]]` -> `"rows 1–6, 11"`.
 */
export function formatRowRanges(rows: ReadonlyArray<readonly [number, number]>): string {
  if (rows.length === 0) return ""
  const parts = rows.map(([from, to]) => {
    const start = from + 1
    const end = Math.max(from, to) + 1
    return start === end ? `${start}` : `${start}\u2013${end}`
  })
  return `rows ${parts.join(", ")}`
}

export function WalkthroughSteps({
  steps,
  activeStepIndex,
  onSelectStep,
  className,
}: WalkthroughStepsProps) {
  if (steps.length === 0) return null

  return (
    <div className={cx("mfb-steps", className)} role="list" aria-label="Walkthrough steps">
      {steps.map((step, index) => {
        const isActive = index === activeStepIndex
        const isDone = activeStepIndex >= 0 && index < activeStepIndex
        const rowLabel = formatRowRanges(step.rows)

        return (
          <div key={`${index}-${step.title}`} role="listitem">
            <button
              type="button"
              className={cx(
                "mfb-step",
                isActive && "mfb-step--active",
                isDone && "mfb-step--done",
              )}
              aria-current={isActive ? "step" : undefined}
              onClick={() => onSelectStep?.(index, step)}
            >
              <span className="mfb-step__num" aria-hidden="true">
                {isDone ? "\u2713" : index + 1}
              </span>
              <span className="mfb-step__body">
                <span className="mfb-step__top">
                  <span className="mfb-step__title">{step.title}</span>
                  {rowLabel && <span className="mfb-step__rows">{rowLabel}</span>}
                </span>
                {step.note && <span className="mfb-step__note">{step.note}</span>}
              </span>
            </button>
          </div>
        )
      })}
    </div>
  )
}
