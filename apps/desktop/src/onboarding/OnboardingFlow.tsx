import { useEffect, useState } from "react"
import { toAppError } from "@meatfirewall/shared"
import { useConnectionsAndModels } from "../bridge/hooks.ts"
import { useCore } from "../bridge/index.tsx"
import { ErrorBanner, flareLogo } from "../components/index.ts"
import { cleanUpTempConnections } from "../settings/models/tempConnections.ts"
import { CodeHostStep } from "./CodeHostStep.tsx"
import { ModelHostStep } from "./ModelHostStep.tsx"
import { ModelStep } from "./ModelStep.tsx"
import "./onboarding.css"

/** 1: where the pull requests are. 2: the reviewer model, on a host that is connected first. */
export type OnboardingStep = 1 | 2

export interface OnboardingFlowProps {
  initialStep?: OnboardingStep
  onComplete: () => void
}

export function OnboardingFlow({ initialStep = 1, onComplete }: OnboardingFlowProps) {
  const client = useCore()
  const [step, setStep] = useState<OnboardingStep>(initialStep)
  /** In step 2: the person's own choice of screen. Until then a connected host decides. */
  const [part, setPart] = useState<"host" | "model" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { connections, connQuery } = useConnectionsAndModels({ models: false })

  useEffect(() => {
    void cleanUpTempConnections(client)
  }, [client])

  const finish = async () => {
    setError(null)
    try {
      await client.call("settings.update", { patch: { onboarded: true } })
      flareLogo()
      onComplete()
    } catch (err) {
      setError(toAppError(err).message)
    }
  }

  const hasHost = connections.length > 0
  const shown = part ?? (connQuery.data ? (hasHost ? "model" : "host") : connQuery.error ? "host" : null)

  return (
    <div className="mf-onboarding-backdrop">
      {error && <ErrorBanner title="Could not finish the setup" message={error} onRetry={() => void finish()} />}
      {step === 1 && <CodeHostStep onNext={() => setStep(2)} />}
      {step === 2 && shown === "host" && <ModelHostStep onBack={() => setStep(1)} onNext={() => setPart("model")} />}
      {step === 2 && shown === "model" && <ModelStep onBack={() => setPart("host")} onNext={() => void finish()} />}
    </div>
  )
}
