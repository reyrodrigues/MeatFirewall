/** The two setup steps, opened from the empty window. Leaving is always possible: reviewing works without a model. */
import { Button } from "../components/index.ts"
import { OnboardingFlow, type OnboardingStep } from "../onboarding/index.ts"

export default function OnboardingScreen({ step, onDone, onClose }: { step: OnboardingStep; onDone(): void; onClose(): void }) {
  return (
    <div className="app-onboarding">
      <OnboardingFlow initialStep={step} onComplete={onDone} />
      <div className="app-onboarding__skip">
        <Button size="sm" variant="ghost" onClick={onClose}>
          Close setup
        </Button>
      </div>
    </div>
  )
}
