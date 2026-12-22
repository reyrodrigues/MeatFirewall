import { useState } from "react"
import { toAppError, type Connection } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { Button, ErrorBanner, Modal } from "../components/index.ts"
import { ConnectionForm } from "../settings/models/ConnectionForm.tsx"
import { isUnsavedConnection } from "../settings/models/tempConnections.ts"
import { OnboardingCard } from "./OnboardingCard.tsx"
import { KEY_STORE } from "../platform.ts"

export interface ModelHostStepProps {
  onBack: () => void
  onNext: (connection?: Connection) => void
}

export function ModelHostStep({ onBack, onNext }: ModelHostStepProps) {
  const client = useCore()
  const connQuery = useQuery("connections.list", {})
  useEvent("models.changed", () => void connQuery.refetch())
  // What the form below is still trying out is not a connected host yet.
  const connections = (connQuery.data?.connections ?? []).filter((c) => !isUnsavedConnection(c.id))

  const [editing, setEditing] = useState<Connection | null>(null)
  const [removing, setRemoving] = useState<Connection | null>(null)
  const [busy, setBusy] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)

  const remove = async () => {
    if (!removing) return
    setBusy(true)
    setRemoveError(null)
    try {
      // Key first, so that a failure cannot strand it in the Keychain.
      await client.setConnectionKey(removing.id, null)
      await client.call("connections.delete", { id: removing.id })
      setRemoving(null)
      await connQuery.refetch()
    } catch (err) {
      setRemoveError(toAppError(err).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <OnboardingCard
      stepLabel="Step 2 of 2"
      title="Connect a model host"
      description={`First, where your reviewer model runs. You choose the model next. API keys are stored in ${KEY_STORE}.`}
      footer={
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
      }
    >
      {connQuery.error && (
        <ErrorBanner title="Could not load your hosts" message={connQuery.error.message} onRetry={() => void connQuery.refetch()} />
      )}

      {connections.length > 0 && !editing && (
        <div className="mf-onboarding-hosts">
          <div className="mf-onboarding-hosts__head">
            <span>
              {connections.length} {connections.length === 1 ? "host" : "hosts"} already connected
            </span>
            <Button size="sm" variant="primary" onClick={() => onNext(connections[0])}>
              Continue
            </Button>
          </div>
          {connections.map((c) => (
            <div key={c.id} className="mf-onboarding-hosts__row">
              <span className="mf-onboarding-hosts__name">{c.name}</span>
              <code>{c.baseUrl}</code>
              <Button size="sm" variant="ghost" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c)}>
                Edit
              </Button>
              <Button size="sm" variant="ghost" aria-label={`Remove ${c.name}`} onClick={() => setRemoving(c)}>
                Remove
              </Button>
            </div>
          ))}
        </div>
      )}

      {editing ? (
        <ConnectionForm
          key={editing.id}
          existing={editing}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            void connQuery.refetch()
          }}
        />
      ) : (
        <ConnectionForm key="new" showCancel={false} submitLabel="Save and continue" onSaved={(saved) => onNext(saved)} />
      )}

      <Modal
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name ?? "host"}?`}
        description={`This removes the connection and deletes its API key from ${KEY_STORE}.`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void remove()}>
              Remove host
            </Button>
          </>
        }
      >
        {removeError && <ErrorBanner message={removeError} />}
      </Modal>
    </OnboardingCard>
  )
}
