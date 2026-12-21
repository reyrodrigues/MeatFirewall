import type { Connection } from "@meatfirewall/shared"
import { useQuery } from "../bridge/index.tsx"
import { Button } from "../components/index.ts"
import { ConnectionForm } from "../settings/models/ConnectionForm.tsx"
import { OnboardingCard } from "./OnboardingCard.tsx"

export interface OnboardingStep1HostProps {
  onNext: (connection?: Connection) => void
}

export function OnboardingStep1Host({ onNext }: OnboardingStep1HostProps) {
  const connQuery = useQuery("connections.list", {})
  const connections = connQuery.data?.connections ?? []

  return (
    <OnboardingCard
      stepLabel="Step 1 of 3 · Connect a model host"
      title="Connect a model host"
      description="Pick any host below, enter its API key if required, and test the connection. Keys are stored in the macOS Keychain."
    >
      {connections.length > 0 && (
        <div className="mf-onboarding-existing">
          <span>
            {connections.length} {connections.length === 1 ? "host" : "hosts"} already connected (
            {connections.map((c) => c.name).join(", ")})
          </span>
          <Button size="sm" variant="primary" onClick={() => onNext(connections[0])}>
            Continue to models →
          </Button>
        </div>
      )}

      <ConnectionForm
        showCancel={false}
        submitLabel="Save & continue →"
        onSaved={(saved) => onNext(saved)}
      />
    </OnboardingCard>
  )
}
