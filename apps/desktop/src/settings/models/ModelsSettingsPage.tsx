import { useCallback, useMemo, useState } from "react"
import { toAppError, type Connection, type ModelInfo, type ModelRef } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../../bridge/index.tsx"
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  FieldRow,
  Modal,
  NoticeBanner,
  SearchInput,
  SegmentedControl,
  Stepper,
  Toggle,
  cx,
} from "../../components/index.ts"
import {
  ModelPickerPopover,
  connectionMonogram,
  filterModels,
  formatContextWindow,
  formatEffortLabel,
  formatToolsCapability,
  groupModelsByConnection,
  isSameModelRef,
  resolveEffort,
} from "../../model-picker/index.ts"
import { ConnectionForm } from "./ConnectionForm.tsx"
import "./models-settings.css"

export interface ModelsSettingsPageProps {
  className?: string
}

interface InlineTestStatus {
  testing: boolean
  ok?: boolean
  latencyMs?: number
  message?: string
}

export function ModelsSettingsPage({ className }: ModelsSettingsPageProps) {
  const client = useCore()
  const connQuery = useQuery("connections.list", {})
  const modelsQuery = useQuery("models.list", {})
  const settingsQuery = useQuery("settings.get", {})

  const [refreshingAll, setRefreshingAll] = useState(false)
  const [catalogueFilter, setCatalogueFilter] = useState("")
  const [savedNotice, setSavedNotice] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [testByConn, setTestByConn] = useState<Record<string, InlineTestStatus>>({})

  const [modalMode, setModalMode] = useState<"closed" | "add" | "edit">("closed")
  const [editingConn, setEditingConn] = useState<Connection | undefined>(undefined)
  const [deletingConn, setDeletingConn] = useState<Connection | null>(null)
  const [deleting, setDeleting] = useState(false)

  const refetchAll = useCallback(async () => {
    await Promise.all([connQuery.refetch(), modelsQuery.refetch(), settingsQuery.refetch()])
  }, [connQuery, modelsQuery, settingsQuery])

  useEvent("models.changed", () => {
    void connQuery.refetch()
    void modelsQuery.refetch()
    void settingsQuery.refetch()
  })

  const connections = connQuery.data?.connections ?? []
  const models = modelsQuery.data?.models ?? []
  const modelErrors = modelsQuery.data?.errors ?? []
  const settings = settingsQuery.data?.settings

  const reviewerModel = settings?.reviewerModel ?? null
  const selectedModelInfo: ModelInfo | undefined = useMemo(
    () =>
      reviewerModel
        ? models.find(
            (m) => m.connectionId === reviewerModel.connectionId && m.id === reviewerModel.modelId,
          )
        : undefined,
    [models, reviewerModel],
  )

  const modelCountByConn = useMemo(() => {
    const counts = new Map<string, number>()
    for (const m of models) {
      counts.set(m.connectionId, (counts.get(m.connectionId) ?? 0) + 1)
    }
    return counts
  }, [models])

  const filteredCatalogue = useMemo(
    () => filterModels(models, connections, catalogueFilter),
    [models, connections, catalogueFilter],
  )
  const catalogueGroups = useMemo(
    () => groupModelsByConnection(filteredCatalogue, connections),
    [filteredCatalogue, connections],
  )

  const updateSettings = async (patch: Record<string, unknown>) => {
    setSettingsError(null)
    try {
      await client.call("settings.update", { patch })
      await settingsQuery.refetch()
      setSavedNotice(true)
    } catch (err) {
      setSettingsError(toAppError(err).message)
    }
  }

  const handleSelectReviewerModel = (next: ModelRef) => {
    void updateSettings({ reviewerModel: next })
  }

  const handleRefreshAll = async () => {
    setRefreshingAll(true)
    try {
      await client.call("models.list", { refresh: true })
      await refetchAll()
    } finally {
      setRefreshingAll(false)
    }
  }

  const handleTestConnection = async (conn: Connection) => {
    setTestByConn((prev) => ({ ...prev, [conn.id]: { testing: true } }))
    try {
      const res = await client.call("connections.test", { id: conn.id })
      setTestByConn((prev) => ({
        ...prev,
        [conn.id]: {
          testing: false,
          ok: res.ok,
          latencyMs: res.latencyMs,
          message: res.error?.message,
        },
      }))
      await connQuery.refetch()
    } catch (err) {
      setTestByConn((prev) => ({
        ...prev,
        [conn.id]: { testing: false, ok: false, message: toAppError(err).message },
      }))
    }
  }

  const handleConfirmDelete = async () => {
    if (!deletingConn) return
    setDeleting(true)
    try {
      await client.setConnectionKey(deletingConn.id, null)
      await client.call("connections.delete", { id: deletingConn.id })
      setDeletingConn(null)
      await refetchAll()
    } catch (err) {
      setSettingsError(toAppError(err).message)
    } finally {
      setDeleting(false)
    }
  }

  const activeEffort = selectedModelInfo
    ? resolveEffort(selectedModelInfo, reviewerModel?.effort)
    : undefined

  return (
    <div className={cx("settings-main", className)}>
      <div className="page-head">
        <h1>Models</h1>
        <p>
          Connect model hosts once, then pick the reviewer MeatFirewall uses to brief files and answer
          questions. Keys are stored in the macOS Keychain.
        </p>
      </div>

      {settingsError && (
        <ErrorBanner
          message={settingsError}
          onDismiss={() => setSettingsError(null)}
        />
      )}

      <div className="settings-cols">
        <div className="settings-left">
          <section className="block" aria-label="Model connections">
            <div className="block-head">
              <h3>Model connections</h3>
              <span className="sub">{connections.length} configured</span>
              <span className="spacer" />
              <Button
                size="sm"
                variant="ghost"
                loading={refreshingAll}
                onClick={() => void handleRefreshAll()}
              >
                Refresh all
              </Button>
            </div>

            {connections.length === 0 ? (
              <EmptyState
                title="No model hosts connected"
                description="Add a connection to fetch models and choose a reviewer."
              />
            ) : (
              <div className="mf-conn-list">
                {connections.map((conn) => {
                  const inlineTest = testByConn[conn.id]
                  const count = modelCountByConn.get(conn.id) ?? 0
                  const testOk = inlineTest?.ok ?? conn.lastTest?.ok
                  const latencyMs = inlineTest?.latencyMs ?? conn.lastTest?.latencyMs
                  const testErr = inlineTest?.ok === false ? inlineTest.message : conn.lastTest?.ok === false ? conn.lastTest.message : undefined

                  return (
                    <div key={conn.id} className="mf-conn-item">
                      <div className="mf-conn">
                        <div className="mf-conn__icon" aria-hidden="true">
                          {connectionMonogram(conn.name)}
                        </div>
                        <div className="mf-conn__info">
                          <div className="mf-conn__name">
                            <span>{conn.name}</span>
                            <Badge>{conn.kind === "anthropic" ? "Anthropic" : "OpenAI-compatible"}</Badge>
                            {conn.zdrOnly && <Badge variant="blue">ZDR only</Badge>}
                            {testOk === true && <Badge variant="green">Connected</Badge>}
                            {testOk === false && <Badge variant="red">Error</Badge>}
                          </div>
                          <div className="mf-conn__meta">
                            <code>{conn.baseUrl}</code>
                            {" · "}
                            {conn.hasKey ? "Key in Keychain" : "No key"}
                            {" · "}
                            {count} {count === 1 ? "model" : "models"}
                            {testOk === true && latencyMs !== undefined ? ` · ${latencyMs} ms` : ""}
                            {testOk === undefined ? " · not tested" : ""}
                          </div>
                        </div>
                        <div className="mf-conn__actions">
                          <Button
                            size="sm"
                            loading={Boolean(inlineTest?.testing)}
                            onClick={() => void handleTestConnection(conn)}
                          >
                            Test
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setEditingConn(conn)
                              setModalMode("edit")
                            }}
                          >
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Delete ${conn.name}`}
                            onClick={() => setDeletingConn(conn)}
                          >
                            Delete
                          </Button>
                        </div>
                      </div>
                      {testErr && (
                        <div className="mf-conn__error" role="alert">
                          {testErr}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            <button
              type="button"
              className="mf-add-conn"
              onClick={() => {
                setEditingConn(undefined)
                setModalMode("add")
              }}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              Add connection
            </button>
          </section>

          <section className="block" aria-label="Reviewer defaults">
            <div className="block-head">
              <h3>Reviewer defaults</h3>
              <span className="spacer" />
              {savedNotice && <Badge variant="green">Saved</Badge>}
            </div>

            <FieldRow
              label="Reviewer model"
              help="Used for pre-review briefs and chat. Each PR remembers its own model."
            >
              <ModelPickerPopover
                value={reviewerModel}
                connections={connections}
                models={models}
                placement="bottom"
                align="end"
                onChange={handleSelectReviewerModel}
              />
            </FieldRow>

            <FieldRow
              label="Effort level"
              help="Built from the selected model's own effort levels. Higher effort spends more reasoning tokens."
            >
              {selectedModelInfo && selectedModelInfo.efforts.length > 0 && activeEffort && reviewerModel ? (
                <SegmentedControl
                  aria-label="Default effort level"
                  value={activeEffort}
                  options={selectedModelInfo.efforts.map((level) => ({
                    value: level,
                    label: formatEffortLabel(level),
                  }))}
                  onChange={(effort) =>
                    handleSelectReviewerModel({
                      ...reviewerModel,
                      effort,
                    })
                  }
                />
              ) : (
                <span className="mf-muted-note">
                  {reviewerModel ? "No effort levels reported by this model" : "Choose a model first"}
                </span>
              )}
            </FieldRow>

            <div className="mf-divider" />

            <FieldRow
              label="Run pre-review when a PR is opened"
              help="Capturing a PR never spends tokens. Re-briefing stays manual."
            >
              <Toggle
                aria-label="Run pre-review when a PR is opened"
                checked={settings?.prereview.auto ?? true}
                onChange={(auto) =>
                  void updateSettings({
                    prereview: { ...(settings?.prereview ?? { concurrency: 3, maxBriefTokens: 16000 }), auto },
                  })
                }
              />
            </FieldRow>

            <FieldRow
              label="Parallel brief calls"
              help="Files briefed at the same time. Lower if you hit rate limits."
            >
              <Stepper
                aria-label="Parallel brief calls"
                value={settings?.prereview.concurrency ?? 3}
                min={1}
                max={8}
                onChange={(concurrency) =>
                  void updateSettings({
                    prereview: { ...(settings?.prereview ?? { auto: true, maxBriefTokens: 16000 }), concurrency },
                  })
                }
              />
            </FieldRow>

            <FieldRow
              label="Max tokens per brief (includes reasoning)"
              help="Includes reasoning tokens. Default 16,000 so reasoning models have room before outputting JSON."
            >
              <Stepper
                aria-label="Max tokens per brief"
                value={settings?.prereview.maxBriefTokens ?? 16000}
                min={2000}
                max={128000}
                step={2000}
                formatValue={(v) => v.toLocaleString()}
                onChange={(maxBriefTokens) =>
                  void updateSettings({
                    prereview: { ...(settings?.prereview ?? { auto: true, concurrency: 3 }), maxBriefTokens },
                  })
                }
              />
            </FieldRow>
          </section>
        </div>

        <div className="settings-right">
          <section className="block mf-catalogue-block" aria-label="Model catalogue">
            <div className="block-head">
              <h3>Model catalogue</h3>
              <span className="spacer" />
              <Badge>{models.length} {models.length === 1 ? "model" : "models"}</Badge>
            </div>

            <SearchInput
              value={catalogueFilter}
              onValueChange={setCatalogueFilter}
              placeholder="Filter models…"
              aria-label="Filter models"
              shortcut="⌘F"
            />

            {modelErrors.length > 0 && (
              <div className="mf-mp-errors">
                {modelErrors.map((err) => {
                  const name = connections.find((c) => c.id === err.connectionId)?.name ?? err.connectionId
                  return (
                    <NoticeBanner key={`${err.connectionId}:${err.message}`} variant="warn" title={name}>
                      {err.message}
                    </NoticeBanner>
                  )
                })}
              </div>
            )}

            <div className="mf-catalogue-list">
              {catalogueGroups.length === 0 ? (
                <div className="mf-mp-empty">
                  {catalogueFilter.trim()
                    ? `No models match “${catalogueFilter.trim()}”.`
                    : "Connect a host to load models."}
                </div>
              ) : (
                catalogueGroups.map((group) => (
                  <div key={group.connectionId}>
                    <div className="mf-mp-group-label">{group.connectionName}</div>
                    {group.models.map((m) => {
                      const isReviewer = isSameModelRef(reviewerModel, {
                        connectionId: m.connectionId,
                        modelId: m.id,
                      })
                      const ctx = formatContextWindow(m.contextWindow)
                      const tools = formatToolsCapability(m.tools)

                      return (
                        <button
                          key={`${m.connectionId}:${m.id}`}
                          type="button"
                          className={cx("mf-model-row", isReviewer && "is-reviewer")}
                          onClick={() =>
                            handleSelectReviewerModel({
                              connectionId: m.connectionId,
                              modelId: m.id,
                              effort: resolveEffort(m, isReviewer ? reviewerModel?.effort : undefined),
                            })
                          }
                        >
                          <span className="mf-model-row__name">{m.name}</span>
                          <span className="mf-model-row__id">{m.id}</span>
                          {isReviewer && <Badge variant="amber">Reviewer</Badge>}
                          {m.efforts.length > 0 && <Badge variant="blue">Effort</Badge>}
                          <Badge>{ctx === "Unknown" ? "Context: Unknown" : ctx}</Badge>
                          <Badge>{tools === "Unknown" ? "Tools: Unknown" : tools}</Badge>
                        </button>
                      )
                    })}
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>

      <Modal
        open={modalMode !== "closed"}
        onClose={() => {
          setModalMode("closed")
          setEditingConn(undefined)
        }}
        title={modalMode === "edit" ? `Edit ${editingConn?.name ?? "connection"}` : "Add model connection"}
        description="Choose a host, configure its address and key, and test the connection."
        size="wide"
      >
        <ConnectionForm
          existing={modalMode === "edit" ? editingConn : undefined}
          onCancel={() => {
            setModalMode("closed")
            setEditingConn(undefined)
          }}
          onSaved={() => {
            setModalMode("closed")
            setEditingConn(undefined)
            void refetchAll()
          }}
        />
      </Modal>

      <Modal
        open={deletingConn !== null}
        onClose={() => setDeletingConn(null)}
        title={`Delete ${deletingConn?.name ?? "connection"}?`}
        description="This removes the connection and deletes its API key from the macOS Keychain."
        footer={
          <>
            <span className="mf-form-actions__spacer" />
            <Button variant="ghost" onClick={() => setDeletingConn(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={deleting} onClick={() => void handleConfirmDelete()}>
              Delete connection
            </Button>
          </>
        }
      >
        {deletingConn && reviewerModel?.connectionId === deletingConn.id ? (
          <NoticeBanner variant="warn">
            This connection provides your current reviewer model. Deleting it will clear the default
            reviewer model until you choose another one.
          </NoticeBanner>
        ) : (
          <p className="mf-delete-copy">
            Existing briefs already saved on disk are kept, but future briefs and chat cannot use this
            connection.
          </p>
        )}
      </Modal>
    </div>
  )
}
