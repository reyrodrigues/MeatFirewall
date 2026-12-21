import { useEffect, useState, type ReactNode } from "react"
import { toAppError } from "@meatfirewall/shared"
import { useCore } from "../bridge/index.tsx"
import { Button, ErrorBanner } from "../components/index.ts"
import { OnboardingCard } from "./OnboardingCard.tsx"
import { OnboardingStep1Host } from "./OnboardingStep1Host.tsx"
import { OnboardingStep2Model } from "./OnboardingStep2Model.tsx"
import { cleanUpTempConnections } from "../settings/models/tempConnections.ts"
import "./onboarding.css"

export type OnboardingStep = 1 | 2 | 3

export interface OnboardingStep3Context {
  onBack: () => void
  onComplete: () => Promise<void>
  completing: boolean
  /** Why finishing failed. Show it: nothing else on the screen will. */
  error: string | null
}

export interface OnboardingFlowProps {
  initialStep?: OnboardingStep
  onComplete: () => void
  /** Slot for Onboarding Step 3 (agent hooks, owned by 4A/3B). */
  renderStep3?: (ctx: OnboardingStep3Context) => ReactNode
}

export function OnboardingFlow({
  initialStep = 1,
  onComplete,
  renderStep3,
}: OnboardingFlowProps) {
  const client = useCore()
  const [step, setStep] = useState<OnboardingStep>(initialStep)
  const [completing, setCompleting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** Step 3 is shown only once a saved reviewer model has been seen. */
  const [modelSaved, setModelSaved] = useState(false)
  const [checks, setChecks] = useState(0)

  useEffect(() => {
    void cleanUpTempConnections(client)
  }, [client])

  const hasModel = async () => (await client.call("settings.get", {})).settings.reviewerModel !== null

  useEffect(() => {
    if (step !== 3) {
      setModelSaved(false)
      return
    }
    let stale = false
    setError(null)
    hasModel().then(
      (ok) => {
        if (stale) return
        if (ok) setModelSaved(true)
        else setStep(2)
      },
      (err) => !stale && setError(toAppError(err).message),
    )
    return () => {
      stale = true
    }
  }, [step, checks, client])

  const finishOnboarding = async () => {
    setCompleting(true)
    setError(null)
    try {
      // It may have gone since step 3 opened, for example with its host.
      if (!(await hasModel())) {
        setStep(2)
        return
      }
      await client.call("settings.update", { patch: { onboarded: true } })
      onComplete()
    } catch (err) {
      setError(toAppError(err).message)
    } finally {
      setCompleting(false)
    }
  }

  return (
    <div className="mf-onboarding-backdrop">
      {step === 1 && <OnboardingStep1Host onNext={() => setStep(2)} />}

      {step === 2 && (
        <OnboardingStep2Model
          onBack={() => setStep(1)}
          onNext={() => setStep(3)}
        />
      )}

      {step === 3 && !modelSaved && (
        <OnboardingCard stepLabel="Step 3 of 3 · Agent hooks" title="One moment" description="Checking your reviewer model.">
          {error && <ErrorBanner message={error} onRetry={() => setChecks((n) => n + 1)} />}
        </OnboardingCard>
      )}

      {step === 3 &&
        modelSaved &&
        (renderStep3 ? (
          renderStep3({
            onBack: () => setStep(2),
            onComplete: finishOnboarding,
            completing,
            error,
          })
        ) : (
          <OnboardingCard
            stepLabel="Step 3 of 3 · Agent hooks"
            title="Install agent capture hooks"
            description="Agent hooks let MeatFirewall capture pull requests automatically when an agent runs gh pr create. You can install or manage them anytime in Settings → Agents."
            footer={
              <>
                <Button variant="ghost" onClick={() => setStep(2)}>
                  ← Back
                </Button>
                <span className="mf-onboarding-foot__spacer" />
                <Button variant="primary" loading={completing} onClick={() => void finishOnboarding()}>
                  Finish setup
                </Button>
              </>
            }
          >
            {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
            <p className="mf-onboarding-step3-placeholder">
              You can skip hook setup for now and add pull requests manually, or install hooks later from Settings → Agents.
            </p>
          </OnboardingCard>
        ))}
    </div>
  )
}
