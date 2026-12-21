/** 3A's first-run flow, with a way past it: reviewing works without a model. */
import { Button } from "../components/index.ts"
import { OnboardingFlow } from "../onboarding/index.ts"

export default function OnboardingScreen({ onDone, onSkip }: { onDone(): void; onSkip(): void }) {
  return (
    <div className="app-onboarding">
      <OnboardingFlow onComplete={onDone} />
      <div className="app-onboarding__skip">
        <Button size="sm" variant="ghost" onClick={onSkip}>
          Continue without briefs
        </Button>
      </div>
    </div>
  )
}
