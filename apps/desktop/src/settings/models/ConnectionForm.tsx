import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
import { openExternal } from "../../app/external.ts"
import { useCore } from "../../bridge/index.tsx"
import {
  Badge,
  Button,
  Checkbox,
  Disclosure,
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
  classifyTestErrorField,
  groupedPresets,
  parseManualModels,
  termsWarningFor,
  validateConnectionForm,
} from "./connectionValidation.ts"
import { adoptConnection, rememberTempConnection, removeTempConnection } from "./tempConnections.ts"
import { KEY_STORE } from "../../platform.ts"
import "./models-settings.css"

/** Storing the key failed: shown under the key, whatever the error code. */
class KeyStoreError extends Error {}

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
  const presetGroups = useMemo(() => groupedPresets(), [])

  const initialPreset = existing ? presetFor(existing) : null
  const [selectedPreset, setSelectedPreset] = useState<ProviderPreset | null>(initialPreset)
  const [name, setName] = useState(existing?.name ?? "")
  const [kind, setKind] = useState<ConnectionKind>(existing?.kind ?? "openai-compatible")
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "")
  const [placeholderValues, setPlaceholderValues] = useState<Record<string, string>>({})
  const [apiKey, setApiKey] = useState("")
  const [zdrOnly, setZdrOnly] = useState(existing?.zdrOnly ?? false)
  const [maxParallel, setMaxParallel] = useState(existing?.maxParallel ?? initialPreset?.defaultParallel ?? 3)
  /** The preset whose terms warning was accepted. Another warning needs its own acceptance. */
  const [acceptedTerms, setAcceptedTerms] = useState<string | null>(() =>
    existing ? ((initialPreset?.termsWarning ? initialPreset : termsWarningFor(existing.baseUrl))?.id ?? null) : null,
  )
  const [manualModelsText, setManualModelsText] = useState((existing?.manualModels ?? []).join("\n"))
  const manualModelsRef = useRef<TextFieldHandle>(null)

  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [keyError, setKeyError] = useState<string | null>(null)
  const [testState, setTestState] = useState<TestState>({ status: "idle" })

  /** The connection saved so the person's entries can be tested, until they save or leave. */
  const tempIdRef = useRef<string | null>(null)
  /** Saving and deleting run one after another, so a late answer cannot undo a clean-up. */
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())
  const mountedRef = useRef(true)
  /** Goes up whenever what was tested changes, so an old answer is not shown. */
  const testRun = useRef(0)

  const queued = useCallback(<T,>(job: () => Promise<T>): Promise<T> => {
    const next = queueRef.current.catch(() => {}).then(job)
    queueRef.current = next
    return next
  }, [])

  const discardTemp = useCallback(() =>
    queued(async () => {
      const id = tempIdRef.current
      if (!id) return
      tempIdRef.current = null
      await removeTempConnection(client, id)
    }), [client, queued])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      void discardTemp()
    }
  }, [discardTemp])

  const resetTest = () => {
    testRun.current++
    setTestState({ status: "idle" })
  }

  const selectPreset = (preset: ProviderPreset) => {
    setSelectedPreset(preset)
    setName(preset.name)
    setKind(preset.kind)
    setBaseUrl(preset.baseUrl)
    setPlaceholderValues({})
    setApiKey("")
    setZdrOnly(false)
    setMaxParallel(preset.defaultParallel)
    setAcceptedTerms(null)
    setManualModelsText("")
    setSubmitted(false)
    setSaveError(null)
    setKeyError(null)
    resetTest()
    onPresetSelected?.(preset)
  }

  const handleBackToPicker = () => {
    void discardTemp()
    setSelectedPreset(null)
    resetTest()
    setSaveError(null)
    setKeyError(null)
    onPresetSelected?.(null)
  }

  const handleCancel = () => {
    void discardTemp()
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
                    {!preset.keyRequired && !preset.cli && <Badge>No key</Badge>}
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
  const values = { name, baseUrl, placeholderValues, apiKey, kind, termsAccepted: false }
  // The address decides which terms apply, so it is normalised before asking.
  const address = validateConnectionForm(selectedPreset, values, existing).normalizedUrl
  const warned = selectedPreset.termsWarning ? selectedPreset : termsWarningFor(address ?? "")
  const termsAccepted = warned !== undefined && acceptedTerms === warned.id
  const validation = validateConnectionForm(selectedPreset, { ...values, termsAccepted }, existing)
  const moved = validation.baseUrlChanged || validation.kindChanged

  const showManualModels =
    selectedPreset.modelListing === "manual" ||
    selectedPreset.group === "plan" ||
    selectedPreset.cli !== undefined ||
    selectedPreset.id === "custom"

  /** Test can use the stored connection only while its address, format and key are unchanged. */
  const testsSaved = Boolean(existing && !moved && !apiKey.trim())
  const unsavedElsewhere =
    existing !== undefined &&
    testsSaved &&
    (name.trim() !== existing.name ||
      maxParallel !== (existing.maxParallel ?? initialPreset?.defaultParallel ?? 3) ||
      (Boolean(selectedPreset.zdrBody) && zdrOnly !== (existing.zdrOnly ?? false)) ||
      (showManualModels && parseManualModels(manualModelsText).join("\n") !== (existing.manualModels ?? []).join("\n")))

  const buildSavePayload = () => {
    const manualModels = showManualModels
      ? parseManualModels(manualModelsRef.current?.getValue() ?? manualModelsText)
      : undefined
    return {
      name: name.trim(),
      kind,
      presetId: selectedPreset.id,
      baseUrl: validation.normalizedUrl!,
      maxParallel,
      zdrOnly: selectedPreset.zdrBody ? zdrOnly : undefined,
      manualModels: manualModels && manualModels.length > 0 ? manualModels : undefined,
    }
  }

  /**
   * Saves the connection, then its key. Without an id it saves the temporary one, whose id is
   * recorded before the key is stored, so a retry reuses it and leaving the form deletes it.
   */
  const persist = async (payload: ReturnType<typeof buildSavePayload>, id?: string): Promise<Connection> => {
    const { connection } = await client.call("connections.save", { ...payload, id: id ?? tempIdRef.current ?? undefined })
    if (!id) {
      tempIdRef.current = connection.id
      rememberTempConnection(connection.id)
    }
    const key = apiKey.trim()
    try {
      if (key) await client.setConnectionKey(connection.id, key)
      // A key tried earlier and since removed from the field must not stay behind.
      else if (!id && connection.hasKey) await client.setConnectionKey(connection.id, null)
    } catch (err) {
      throw new KeyStoreError(toAppError(err).message)
    }
    return { ...connection, hasKey: Boolean(key) || (Boolean(id) && connection.hasKey) }
  }

  const startAttempt = () => {
    setSubmitted(true)
    setSaveError(null)
    setKeyError(null)
    return validation.valid
  }

  const handleTest = async () => {
    if (!startAttempt()) return
    const run = ++testRun.current
    const current = () => mountedRef.current && run === testRun.current
    setTestState({ status: "testing" })
    try {
      let testId: string
      if (testsSaved) {
        testId = existing!.id
      } else {
        const payload = buildSavePayload()
        testId = (await queued(() => persist(payload))).id
      }
      // Closed or changed while saving: there is nothing left to test.
      if (!current()) return
      const res = await client.call("connections.test", { id: testId })
      if (!current()) return
      if (res.ok) {
        setTestState({ status: "ok", latencyMs: res.latencyMs, model: res.model })
      } else {
        setTestState({
          status: "error",
          field: classifyTestErrorField(res.error?.code),
          message: res.error?.message ?? "The host did not say why.",
        })
      }
    } catch (err) {
      if (!current()) return
      if (err instanceof KeyStoreError) {
        setTestState({ status: "idle" })
        setKeyError(err.message)
        return
      }
      const appErr = toAppError(err)
      setTestState({ status: "error", field: classifyTestErrorField(appErr.code), message: appErr.message })
    }
  }

  const handleSave = async () => {
    if (!startAttempt()) return
    setSaving(true)
    const payload = buildSavePayload()
    try {
      const saved = await queued(async () => {
        const connection = await persist(payload, existing?.id)
        const temp = tempIdRef.current
        tempIdRef.current = null
        if (temp === connection.id) adoptConnection(temp)
        else if (temp) await removeTempConnection(client, temp)
        return connection
      })
      if (mountedRef.current) onSaved(saved)
    } catch (err) {
      if (!mountedRef.current) return
      if (err instanceof KeyStoreError) setKeyError(err.message)
      else setSaveError(toAppError(err).message)
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  const testing = testState.status === "testing"

  const baseUrlFieldError =
    (submitted ? validation.errors.baseUrl : undefined) ??
    (testState.status === "error" && testState.field === "baseUrl" ? testState.message : undefined)

  const apiKeyFieldError =
    keyError ??
    (submitted ? validation.errors.apiKey : undefined) ??
    (testState.status === "error" && testState.field === "apiKey" ? testState.message : undefined) ??
    (moved && !apiKey.trim() ? validation.errors.apiKey : undefined)

  /** The address of a host we know needs no attention, so it waits under "More options". */
  const fixedAddress = selectedPreset.id !== "custom" && selectedPreset.baseUrl !== ""
  /** Without IDs typed in, such a host has no models at all. */
  const manualFirst = selectedPreset.modelListing === "manual"
  const optionsNeedAttention = Boolean(
    (submitted && validation.errors.name) || (fixedAddress && baseUrlFieldError) || (existing && !presetFor(existing)),
  )

  const addressField = (
    <Input
      label="Base URL"
      value={baseUrl}
      onChange={(e) => {
        setBaseUrl(e.target.value)
        resetTest()
      }}
      placeholder="https://api.example.com/v1"
      error={baseUrlFieldError}
      help="https://, or http:// for this computer and private networks."
    />
  )

  const manualField = showManualModels && (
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
        placeholder="model-id"
        onValueChange={(text) => {
          if (text === manualModelsText) return
          setManualModelsText(text)
          resetTest()
        }}
      />
      <span className="mf-field__help">
        One per line, for models the host does not list.
      </span>
    </div>
  )

  return (
    <div className="mf-conn-form" data-testid="connection-form">
      {/* When editing, the dialog's title already names the host. */}
      {!existing && (
        <div className="mf-conn-form__header">
          <strong>{selectedPreset.name}</strong>
          <Button size="sm" variant="ghost" onClick={handleBackToPicker}>
            ← Choose another host
          </Button>
        </div>
      )}

      {warned && (
        <div className="mf-terms-box">
          <NoticeBanner variant="warn" title="Check the terms">
            {warned.termsWarning}
          </NoticeBanner>
          <Checkbox
            card
            checked={termsAccepted}
            onChange={(checked) => {
              setAcceptedTerms(checked ? warned.id : null)
              if (checked) setSaveError(null)
            }}
            label={`Connect ${warned.name} anyway`}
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

      {selectedPreset.cli && (
        <p className="mf-muted-note">
          Runs <code>{selectedPreset.cli}</code> with the sign-in it already has. No key needed.
        </p>
      )}

      {selectedPreset.regions && selectedPreset.regions.length > 0 && (
        <Select
          label="Region"
          value={
            selectedPreset.regions.find((r) => r.baseUrl === baseUrl)?.baseUrl ??
            selectedPreset.regions[0]!.baseUrl
          }
          onChange={(e) => {
            setBaseUrl(e.target.value)
            resetTest()
          }}
          options={selectedPreset.regions.map((r) => ({ value: r.baseUrl, label: r.label }))}
        />
      )}

      {/* For a host whose address is not known, the address comes first. */}
      {fixedAddress || selectedPreset.cli ? null : (
        <>
          {selectedPreset.id === "custom" && (
            <FieldRow label="API format" help="The API this host speaks.">
              <SegmentedControl
                aria-label="API format"
                value={kind}
                options={[
                  { value: "openai-compatible", label: "OpenAI-compatible" },
                  { value: "anthropic", label: "Anthropic" },
                ]}
                onChange={(next) => {
                  setKind(next)
                  setKeyError(null)
                  resetTest()
                }}
              />
            </FieldRow>
          )}

          {addressField}
        </>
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
              resetTest()
            }}
          />
        ))}

      {!selectedPreset.cli && (
        <Input
          label={selectedPreset.keyRequired ? "API key" : "API key (optional)"}
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(e) => {
            setApiKey(e.target.value)
            setKeyError(null)
            resetTest()
          }}
          placeholder={
            existing?.hasKey && !moved
              ? "Saved. Paste a new key to replace it."
              : selectedPreset.keyRequired
                ? "Paste API key"
                : "Optional"
          }
          error={apiKeyFieldError}
          help={`Kept in ${KEY_STORE} and sent only to this host.`}
        />
      )}

      {selectedPreset.keyUrl && isSafeHttpsUrl(selectedPreset.keyUrl) && (
        <div className="mf-key-link-row">
          <a
            href={selectedPreset.keyUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mf-ext-link"
            onClick={(e) => {
              e.preventDefault()
              openExternal(selectedPreset.keyUrl!)
            }}
          >
            Get a key from {selectedPreset.name} ↗
          </a>
        </div>
      )}

      {selectedPreset.zdrBody && (
        <Checkbox
          checked={zdrOnly}
          onChange={(next) => {
            setZdrOnly(next)
            resetTest()
          }}
          label="Zero data retention only"
          description="Uses only providers that keep none of what you send."
        />
      )}

      {manualFirst && manualField}

      <Disclosure summary="More options" open={optionsNeedAttention}>
        <Input
          label="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={selectedPreset.name}
          error={submitted ? validation.errors.name : undefined}
        />

        {fixedAddress && addressField}

        <FieldRow
          label="Calls at the same time"
          help={`Lower it if you hit rate limits. Default ${selectedPreset.defaultParallel}.`}
        >
          <Stepper
            aria-label="Calls at the same time"
            value={maxParallel}
            min={1}
            max={8}
            onChange={setMaxParallel}
          />
        </FieldRow>

        {/* Models to type in, where the host can list them itself. */}
        {!manualFirst && manualField}
      </Disclosure>

      {testState.status === "ok" && (
        <NoticeBanner variant="good" title="It works">
          {testState.latencyMs !== undefined ? `Answered in ${testState.latencyMs} ms` : "It answered"}
          {testState.model ? ` with ${testState.model}` : ""}
        </NoticeBanner>
      )}

      {testState.status === "error" && testState.field === "general" && testState.message && (
        <ErrorBanner title="The test failed" message={testState.message} />
      )}

      {saveError && <ErrorBanner title="Could not save the host" message={saveError} />}

      {unsavedElsewhere && (
        <span className="mf-muted-note">Save your changes to test them.</span>
      )}

      <div className="mf-form-actions">
        <Button
          variant="outline"
          disabled={saving}
          loading={testing}
          onClick={() => void handleTest()}
        >
          Test
        </Button>
        <span className="mf-form-actions__spacer" />
        {showCancel && onCancel && (
          <Button variant="ghost" onClick={handleCancel}>
            Cancel
          </Button>
        )}
        <Button variant="primary" disabled={testing} loading={saving} onClick={() => void handleSave()}>
          {submitLabel ?? (existing ? "Save changes" : "Save host")}
        </Button>
      </div>
    </div>
  )
}
