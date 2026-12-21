import { useEffect, useMemo, useRef, useState } from "react"
import {
  toAppError,
  type Connection,
  type ConnectionKind,
} from "@meatfirewall/shared"
import {
  baseUrlFields,
  presetFor,
  resolveBaseUrl,
  type ProviderPreset,
} from "@meatfirewall/shared/catalogue"
import { useCore } from "../../bridge/index.tsx"
import {
  Badge,
  Button,
  Checkbox,
  ErrorBanner,
  FieldRow,
  Input,
  NoticeBanner,
  SegmentedControl,
  Select,
  Stepper,
  isSafeHttpsUrl,
} from "../../components/index.ts"
import { TextField, type TextFieldHandle } from "../../review/chat/TextField.tsx"
import {
  PROVIDER_GROUP_LABELS,
  classifyTestErrorField,
  groupedVisiblePresets,
  parseManualModels,
  validateConnectionForm,
} from "./connectionValidation.ts"
import "./models-settings.css"

export interface ConnectionFormProps {
  /** Existing connection when editing; omit when adding a new connection. */
  existing?: Connection
  onSaved: (connection: Connection) => void
  onCancel?: () => void
  submitLabel?: string
  showCancel?: boolean
  onPresetSelected?: (preset: ProviderPreset | null) => void
}

interface TestState {
  status: "idle" | "testing" | "ok" | "error"
  latencyMs?: number
  model?: string
  field?: "apiKey" | "baseUrl" | "general"
  message?: string
}

export function ConnectionForm({
  existing,
  onSaved,
  onCancel,
  submitLabel,
  showCancel = true,
  onPresetSelected,
}: ConnectionFormProps) {
  const client = useCore()
  const presetGroups = useMemo(() => groupedVisiblePresets(), [])

  const initialPreset = existing ? presetFor(existing) : null
  const [selectedPreset, setSelectedPreset] = useState<ProviderPreset | null>(initialPreset)
  const [name, setName] = useState(existing?.name ?? "")
  const [kind, setKind] = useState<ConnectionKind>(existing?.kind ?? "openai-compatible")
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "")
  const [placeholderValues, setPlaceholderValues] = useState<Record<string, string>>({})
  const [apiKey, setApiKey] = useState("")
  const [zdrOnly, setZdrOnly] = useState(existing?.zdrOnly ?? false)
  const [maxParallel, setMaxParallel] = useState(existing?.maxParallel ?? initialPreset?.defaultParallel ?? 3)
  const [termsAccepted, setTermsAccepted] = useState(Boolean(existing))
  const [manualModelsText, setManualModelsText] = useState((existing?.manualModels ?? []).join("\n"))
  const manualModelsRef = useRef<TextFieldHandle>(null)

  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [testState, setTestState] = useState<TestState>({ status: "idle" })
  // If the user tests a brand-new connection before clicking Save, track its id so Save updates it
  // and Cancel / unmount cleans it up.
  const [tempCreatedId, setTempCreatedId] = useState<string | null>(null)
  const uncommittedTempIdRef = useRef<string | null>(null)
  uncommittedTempIdRef.current = tempCreatedId

  const cleanupTempConnection = async (id: string) => {
    if (uncommittedTempIdRef.current === id) {
      uncommittedTempIdRef.current = null
    }
    try {
      await client.setConnectionKey(id, null)
    } catch {
      // Ignore cleanup failure
    }
    try {
      await client.call("connections.delete", { id })
    } catch {
      // Ignore cleanup failure
    }
  }

  useEffect(() => {
    return () => {
      const id = uncommittedTempIdRef.current
      if (id) {
        uncommittedTempIdRef.current = null
        void client
          .setConnectionKey(id, null)
          .catch(() => {})
          .finally(() => {
            void client.call("connections.delete", { id }).catch(() => {})
          })
      }
    }
  }, [client])

  const selectPreset = (preset: ProviderPreset) => {
    setSelectedPreset(preset)
    setName(preset.name)
    setKind(preset.kind)
    setBaseUrl(preset.baseUrl)
    setPlaceholderValues({})
    setApiKey("")
    setZdrOnly(false)
    setMaxParallel(preset.defaultParallel)
    setTermsAccepted(false)
    setManualModelsText("")
    setSubmitted(false)
    setSaveError(null)
    setTestState({ status: "idle" })
    onPresetSelected?.(preset)
  }

  const handleBackToPicker = async () => {
    if (tempCreatedId) {
      const id = tempCreatedId
      setTempCreatedId(null)
      await cleanupTempConnection(id)
    }
    setSelectedPreset(null)
    setTestState({ status: "idle" })
    setSaveError(null)
    onPresetSelected?.(null)
  }

  const handleCancel = async () => {
    if (tempCreatedId) {
      const id = tempCreatedId
      setTempCreatedId(null)
      await cleanupTempConnection(id)
    }
    onCancel?.()
  }

  // Host picker (step 1 of Add Connection / Onboarding 1). No preset is preselected or marked recommended.
  if (!selectedPreset) {
    return (
      <div className="mf-host-picker" data-testid="host-picker">
        {presetGroups.map((group) => (
          <div key={group.group} className="mf-host-group">
            <div className="mf-host-group__label">{group.label}</div>
            <div className="mf-host-grid">
              {group.presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="mf-host-card"
                  onClick={() => selectPreset(preset)}
                >
                  <div className="mf-host-card__top">
                    <span className="mf-host-card__name">{preset.name}</span>
                    {preset.termsWarning && <Badge variant="amber">Terms</Badge>}
                    {!preset.keyRequired && <Badge>No key</Badge>}
                  </div>
                  <div className="mf-host-card__privacy">{preset.privacy}</div>
                </button>
              ))}
            </div>
          </div>
        ))}
        {showCancel && onCancel && (
          <div className="mf-form-actions">
            <span className="mf-form-actions__spacer" />
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        )}
      </div>
    )
  }

  const templateFields = baseUrlFields(selectedPreset.baseUrl)
  const validation = validateConnectionForm(
    selectedPreset,
    { name, baseUrl, placeholderValues, apiKey, termsAccepted },
    existing,
  )

  const showManualModels =
    selectedPreset.modelListing === "manual" ||
    selectedPreset.id === "qwen-token-plan" ||
    selectedPreset.id === "custom"

  const buildSavePayload = (targetId?: string) => {
    const manualModels = showManualModels
      ? parseManualModels(manualModelsRef.current?.getValue() ?? manualModelsText)
      : undefined
    return {
      id: targetId,
      name: name.trim(),
      kind,
      presetId: selectedPreset.id,
      baseUrl: validation.normalizedUrl!,
      maxParallel,
      zdrOnly: selectedPreset.zdrBody ? zdrOnly : undefined,
      manualModels: manualModels && manualModels.length > 0 ? manualModels : undefined,
    }
  }

  const persistConnection = async (targetId?: string): Promise<Connection> => {
    const { connection } = await client.call("connections.save", buildSavePayload(targetId))
    const trimmedKey = apiKey.trim()
    if (trimmedKey) {
      await client.setConnectionKey(connection.id, trimmedKey)
      return { ...connection, hasKey: true }
    }
    return connection
  }

  const handleTest = async () => {
    setSubmitted(true)
    setSaveError(null)
    if (!validation.valid) return

    setTestState({ status: "testing" })
    try {
      let testId: string
      if (existing && !validation.baseUrlChanged && !apiKey.trim()) {
        // Existing connection with unchanged address and no new key: test directly without saving edits.
        testId = existing.id
      } else {
        // New connection, or existing connection with modified URL/key: test via a temporary connection
        // so Cancel never leaves mutated edits behind.
        const temp = await persistConnection(tempCreatedId ?? undefined)
        if (!tempCreatedId) {
          uncommittedTempIdRef.current = temp.id
          setTempCreatedId(temp.id)
        }
        testId = temp.id
      }

      const res = await client.call("connections.test", { id: testId })
      if (res.ok) {
        setTestState({ status: "ok", latencyMs: res.latencyMs, model: res.model })
      } else {
        setTestState({
          status: "error",
          field: classifyTestErrorField(res.error?.code),
          message: res.error?.message ?? "Connection test failed.",
        })
      }
    } catch (err) {
      const appErr = toAppError(err)
      setTestState({
        status: "error",
        field: classifyTestErrorField(appErr.code),
        message: appErr.message,
      })
    }
  }

  const handleSave = async () => {
    setSubmitted(true)
    setSaveError(null)
    if (!validation.valid) return

    setSaving(true)
    try {
      if (existing) {
        const saved = await persistConnection(existing.id)
        if (tempCreatedId) {
          const tempId = tempCreatedId
          setTempCreatedId(null)
          await cleanupTempConnection(tempId)
        }
        onSaved(saved)
      } else {
        const saved = await persistConnection(tempCreatedId ?? undefined)
        uncommittedTempIdRef.current = null
        setTempCreatedId(null)
        onSaved(saved)
      }
    } catch (err) {
      setSaveError(toAppError(err).message)
    } finally {
      setSaving(false)
    }
  }

  const baseUrlFieldError =
    (submitted ? validation.errors.baseUrl : undefined) ??
    (testState.status === "error" && testState.field === "baseUrl" ? testState.message : undefined)

  const apiKeyFieldError =
    (submitted ? validation.errors.apiKey : undefined) ??
    (testState.status === "error" && testState.field === "apiKey" ? testState.message : undefined) ??
    (existing && validation.baseUrlChanged && (selectedPreset.keyRequired || existing.hasKey) && !apiKey.trim()
      ? "Changing the address requires entering the API key again."
      : undefined)

  return (
    <div className="mf-conn-form" data-testid="connection-form">
      <div className="mf-conn-form__header">
        <div className="mf-conn-form__title-row">
          <strong>{selectedPreset.name}</strong>
          <Badge>{PROVIDER_GROUP_LABELS[selectedPreset.group]}</Badge>
        </div>
        {!existing && (
          <Button size="sm" variant="ghost" onClick={() => void handleBackToPicker()}>
            ← Choose another host
          </Button>
        )}
      </div>

      {selectedPreset.termsWarning && (
        <div className="mf-terms-box">
          <NoticeBanner variant="warn" title="Terms warning">
            {selectedPreset.termsWarning}
          </NoticeBanner>
          <Checkbox
            card
            checked={termsAccepted}
            onChange={(checked) => {
              setTermsAccepted(checked)
              if (checked) setSaveError(null)
            }}
            label={`I have read the terms warning for ${selectedPreset.name} and want to connect it anyway`}
          />
          {submitted && validation.errors.terms && (
            <span className="mf-field__error" role="alert">
              {validation.errors.terms}
            </span>
          )}
        </div>
      )}

      <div className="mf-conn-meta-box">
        <div className="mf-conn-meta-box__row">
          <span className="mf-conn-meta-box__label">Privacy</span>
          <span>{selectedPreset.privacy}</span>
        </div>
        {selectedPreset.notes.length > 0 && (
          <div className="mf-conn-meta-box__row">
            <span className="mf-conn-meta-box__label">Notes</span>
            <ul className="mf-conn-notes">
              {selectedPreset.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <Input
        label="Connection name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={selectedPreset.name}
        error={submitted ? validation.errors.name : undefined}
        help="You can connect the same host more than once with different keys."
      />

      {selectedPreset.regions && selectedPreset.regions.length > 0 && (
        <Select
          label="Region"
          value={
            selectedPreset.regions.find((r) => r.baseUrl === baseUrl)?.baseUrl ??
            selectedPreset.regions[0]!.baseUrl
          }
          onChange={(e) => {
            setBaseUrl(e.target.value)
            setTestState({ status: "idle" })
          }}
          options={selectedPreset.regions.map((r) => ({ value: r.baseUrl, label: r.label }))}
        />
      )}

      {selectedPreset.id === "custom" && (
        <FieldRow label="API format" help="Choose Anthropic Messages or OpenAI-compatible chat completions.">
          <SegmentedControl
            aria-label="API format"
            value={kind}
            options={[
              { value: "openai-compatible", label: "OpenAI-compatible" },
              { value: "anthropic", label: "Anthropic" },
            ]}
            onChange={setKind}
          />
        </FieldRow>
      )}

      {templateFields.length > 0 &&
        templateFields.map((field) => (
          <Input
            key={field}
            label={field.charAt(0).toUpperCase() + field.slice(1)}
            value={placeholderValues[field] ?? ""}
            placeholder={`Enter ${field}`}
            onChange={(e) => {
              const nextValues = { ...placeholderValues, [field]: e.target.value }
              setPlaceholderValues(nextValues)
              const resolved = resolveBaseUrl(selectedPreset.baseUrl, nextValues)
              if (resolved) setBaseUrl(resolved)
              setTestState({ status: "idle" })
            }}
          />
        ))}

      <Input
        label="Base URL"
        value={baseUrl}
        onChange={(e) => {
          setBaseUrl(e.target.value)
          setTestState({ status: "idle" })
        }}
        placeholder="https://api.example.com/v1"
        error={baseUrlFieldError}
        help="Use https:// for remote hosts. Plain http:// is allowed only for this computer and private networks."
      />

      <Input
        label={selectedPreset.keyRequired ? "API key" : "API key (optional)"}
        type="password"
        autoComplete="off"
        value={apiKey}
        onChange={(e) => {
          setApiKey(e.target.value)
          setTestState({ status: "idle" })
        }}
        placeholder={
          existing?.hasKey && !validation.baseUrlChanged
            ? "Saved in macOS Keychain — enter a new key to replace"
            : selectedPreset.keyRequired
              ? "Paste API key"
              : "Optional"
        }
        error={apiKeyFieldError}
        help="Stored in the macOS Keychain. Sent only to this connection's address and never readable by the UI."
      />

      {selectedPreset.keyUrl && isSafeHttpsUrl(selectedPreset.keyUrl) && (
        <div className="mf-key-link-row">
          <a
            href={selectedPreset.keyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mf-ext-link"
          >
            Create or view API key on {selectedPreset.name} ↗
          </a>
        </div>
      )}

      {selectedPreset.zdrBody && (
        <Checkbox
          checked={zdrOnly}
          onChange={setZdrOnly}
          label="Zero data retention only"
          description="Route requests only to zero-data-retention endpoints and refuse providers that collect data."
        />
      )}

      {showManualModels && (
        <div className="mf-field">
          <label htmlFor="mf-manual-models" className="mf-field__label">
            Model IDs {selectedPreset.modelListing === "manual" ? "" : "(optional)"}
          </label>
          <TextField
            ref={manualModelsRef}
            id="mf-manual-models"
            draftKey={`conn-manual-models-${existing?.id ?? selectedPreset.id}`}
            initialValue={manualModelsText}
            className="mf-textarea"
            rows={3}
            placeholder="One model or deployment ID per line"
            onValueChange={setManualModelsText}
          />
          <span className="mf-field__help">
            Enter model IDs separated by new lines or commas if this host does not list models automatically.
          </span>
        </div>
      )}

      <FieldRow
        label="Max parallel calls"
        help={`Concurrent requests allowed for this connection (default ${selectedPreset.defaultParallel}).`}
      >
        <Stepper
          aria-label="Max parallel calls"
          value={maxParallel}
          min={1}
          max={8}
          onChange={setMaxParallel}
        />
      </FieldRow>

      {testState.status === "ok" && (
        <NoticeBanner variant="good" title="Connection succeeded">
          {testState.latencyMs !== undefined ? `${testState.latencyMs} ms` : "Reachable"}
          {testState.model ? ` · tested ${testState.model}` : ""}
        </NoticeBanner>
      )}

      {testState.status === "error" && testState.field === "general" && testState.message && (
        <ErrorBanner title="Connection test failed" message={testState.message} />
      )}

      {saveError && <ErrorBanner title="Could not save connection" message={saveError} />}

      <div className="mf-form-actions">
        <Button
          variant="outline"
          loading={testState.status === "testing"}
          onClick={() => void handleTest()}
        >
          Test connection
        </Button>
        <span className="mf-form-actions__spacer" />
        {showCancel && onCancel && (
          <Button variant="ghost" onClick={() => void handleCancel()}>
            Cancel
          </Button>
        )}
        <Button variant="primary" loading={saving} onClick={() => void handleSave()}>
          {submitLabel ?? (existing ? "Save changes" : "Save connection")}
        </Button>
      </div>
    </div>
  )
}
