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
                <span className="mfb-step__title">{step.title}</span>
                {step.note && <span className="mfb-step__note">{step.note}</span>}
              </span>
            </button>
          </div>
        )
      })}
    </div>
  )
}
