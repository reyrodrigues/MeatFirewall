import { useEffect, useState } from "react"
import { toAppError, type ModelRef } from "@meatfirewall/shared"
import { useConnectionsAndModels } from "../bridge/hooks.ts"
import { useCore, useQuery } from "../bridge/index.tsx"
import { Button, ErrorBanner } from "../components/index.ts"
import { ModelListPicker, modelRefFor, resolveEffort } from "../model-picker/index.ts"
import { OnboardingCard } from "./OnboardingCard.tsx"

export interface ModelStepProps {
  onBack: () => void
  onNext: (model: ModelRef) => void
}

export function ModelStep({ onBack, onNext }: ModelStepProps) {
  const client = useCore()
  const {
    connections,
    models,
    modelErrors: errors,
    connQuery,
    modelsQuery,
    loading,
    refreshing: retrying,
    refreshError,
    clearRefreshError,
    refreshAll,
  } = useConnectionsAndModels({ filterUnsaved: false })
  const settingsQuery = useQuery("settings.get", {})

  const [selected, setSelected] = useState<ModelRef | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadError = connQuery.error ?? modelsQuery.error
  const retry = async () => {
    setError(null)
    await refreshAll()
  }

  // Pre-populate only if settings already has a valid reviewerModel matching a live model.
  // Never auto-pick a model on the user's behalf (§6 #11: model choice required before any briefing).
  useEffect(() => {
    if (selected !== null) return
    const saved = settingsQuery.data?.settings.reviewerModel
    if (!saved) return
    const model = models.find((m) => m.connectionId === saved.connectionId && m.id === saved.modelId)
    if (model) setSelected(modelRefFor(model, resolveEffort(model, saved.effort)))
  }, [models, selected, settingsQuery.data])

  const sourceLabel =
    connections.length === 0
      ? "No host connected"
      : connections.length === 1
        ? `Loaded from ${connections[0]!.name}`
        : `Loaded from ${connections.length} hosts`

  const handleContinue = async () => {
    if (!selected) return
    setSaving(true)
    setError(null)
    try {
      await client.call("settings.update", { patch: { reviewerModel: selected } })
      onNext(selected)
    } catch (err) {
      setError(toAppError(err).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <OnboardingCard
      stepLabel="Step 2 of 2"
      title="Choose the reviewer model"
      description="It writes a brief of every file and answers your questions. You can change it at any time."
      footer={
        <>
          <Button variant="ghost" onClick={onBack}>
            Change host
          </Button>
          <span className="mf-onboarding-foot__spacer" />
          <span className="mf-onboarding-source">{sourceLabel}</span>
          <Button
            variant="primary"
            disabled={!selected || !models.some((m) => m.connectionId === selected.connectionId && m.id === selected.modelId)}
            loading={saving}
            onClick={() => void handleContinue()}
          >
            Finish setup
          </Button>
        </>
      }
    >
      {(error || refreshError) && (
        <ErrorBanner
          message={(error ?? refreshError)!}
          onDismiss={() => {
            setError(null)
            clearRefreshError()
          }}
        />
      )}

      {loadError && <ErrorBanner title="Could not load models" message={loadError.message} />}
      {(loadError || errors.length > 0) && (
        <div>
          <Button size="sm" variant="outline" loading={retrying} onClick={() => void retry()}>
            Retry
          </Button>
        </div>
      )}

      <ModelListPicker
        models={models}
        connections={connections}
        value={selected}
        onChange={setSelected}
        errors={errors}
        loading={loading}
        searchPlaceholder="Search models or hosts…"
        emptyMessage="No models were returned by your connected host. Go back to check the connection or add manual model IDs."
      />
    </OnboardingCard>
  )
}
