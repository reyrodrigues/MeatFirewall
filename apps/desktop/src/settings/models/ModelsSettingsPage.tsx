import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toAppError, type Connection, type ModelInfo, type ModelRef, type Settings } from "@meatfirewall/shared"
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
  effortOptions,
  filterModels,
  formatContextWindow,
  formatToolsCapability,
  groupModelsByConnection,
  isSameModelRef,
  modelRefFor,
  resolveEffort,
} from "../../model-picker/index.ts"
import { formatRelativeTime, useSettings } from "../useSettings.ts"
import { ConnectionForm } from "./ConnectionForm.tsx"
import { cleanUpTempConnections, isUnsavedConnection } from "./tempConnections.ts"
import { hasCommandKey, isWindows, KEY_STORE } from "../../platform.ts"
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
  const { settings, saved, error: settingsError, update, retry, dismissError, refetch: refetchSettings } = useSettings()

  const [refreshingAll, setRefreshingAll] = useState(false)
  const [catalogueFilter, setCatalogueFilter] = useState("")
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const [testByConn, setTestByConn] = useState<Record<string, InlineTestStatus>>({})

  const [modalMode, setModalMode] = useState<"closed" | "add" | "edit">("closed")
  const [editingConn, setEditingConn] = useState<Connection | undefined>(undefined)
  const [deletingConn, setDeletingConn] = useState<Connection | null>(null)
  const [deleting, setDeleting] = useState(false)

  const refetchAll = useCallback(async () => {
    await Promise.all([connQuery.refetch(), modelsQuery.refetch(), refetchSettings()])
  }, [connQuery, modelsQuery, refetchSettings])

  useEvent("models.changed", () => void refetchAll())

  useEffect(() => {
    void cleanUpTempConnections(client)
  }, [client])

  const modalOpen = modalMode !== "closed" || deletingConn !== null
  useEffect(() => {
    if (modalOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (!hasCommandKey(e) || e.shiftKey || e.key.toLowerCase() !== "f") return
      e.preventDefault()
      filterRef.current?.focus()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [modalOpen])

  // What a form is still trying out is not a connection yet.
  const connections = (connQuery.data?.connections ?? []).filter((c) => !isUnsavedConnection(c.id))
  const models = (modelsQuery.data?.models ?? []).filter((m) => !isUnsavedConnection(m.connectionId))
  const modelErrors = (modelsQuery.data?.errors ?? []).filter((e) => !isUnsavedConnection(e.connectionId))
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

  const handleSelectReviewerModel = (next: ModelRef) => {
    void update({ reviewerModel: next })
  }

  const updatePrereview = (patch: Partial<Settings["prereview"]>) => {
    void update((prev) => ({ prereview: { ...prev.prereview, ...patch } }))
  }

  const prereview = settings?.prereview
  const unknown = !settings

  const handleRefreshAll = async () => {
    setRefreshingAll(true)
    setRefreshError(null)
    try {
      await client.call("models.list", { refresh: true })
    } catch (err) {
      setRefreshError(toAppError(err).message)
    } finally {
      await refetchAll()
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
    setDeleteError(null)
    try {
      await client.setConnectionKey(deletingConn.id, null)
      await client.call("connections.delete", { id: deletingConn.id })
      setDeletingConn(null)
      await refetchAll()
    } catch (err) {
      setDeleteError(toAppError(err).message)
    } finally {
      setDeleting(false)
    }
  }

  const activeEffort = selectedModelInfo
    ? resolveEffort(selectedModelInfo, reviewerModel?.effort)
    : undefined

  return (
    <div className={cx("mf-models-page", className)}>
      <div className="page-head">
        <h1>Models</h1>
        <p>
          Connect model hosts once, then pick the reviewer MeatFirewall uses to brief files and answer
          questions. Keys are stored in {KEY_STORE}.
        </p>
      </div>

      {settingsError && (
        <ErrorBanner
          title={settings ? "Could not save" : "Could not load settings"}
          message={settingsError.message}
          onRetry={() => void retry()}
          onDismiss={settings ? dismissError : undefined}
        />
      )}
      {refreshError && <ErrorBanner message={refreshError} onDismiss={() => setRefreshError(null)} />}

      <div className="settings-cols">
        <div className="settings-left">
          <section className="block" aria-label="Model connections">
            <div className="block-head">
              <h3>Model connections</h3>
              {connQuery.data && <span className="sub">{connections.length} configured</span>}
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

            {connQuery.error && (
              <ErrorBanner
                title="Could not load connections"
                message={connQuery.error.message}
                onRetry={() => void connQuery.refetch()}
              />
            )}

            {!connQuery.data ? (
              !connQuery.error && <div className="mf-mp-empty">Loading connections…</div>
            ) : connections.length === 0 ? (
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
                            {conn.hasKey ? (isWindows ? "Key saved" : "Key in Keychain") : "No key"}
                            {" · "}
                            {count} {count === 1 ? "model" : "models"}
                            {testOk === true && latencyMs !== undefined ? ` · ${latencyMs} ms` : ""}
                            {testOk === undefined ? " · not tested" : ""}
                            {conn.lastTest ? ` · tested ${formatRelativeTime(conn.lastTest.at)}` : ""}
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
              {saved && <Badge variant="green">Saved</Badge>}
            </div>

            <FieldRow
              label="Reviewer model"
              help="It writes the briefs and answers your questions. Each PR remembers its own model."
            >
              {settings ? (
                <ModelPickerPopover
                  value={reviewerModel}
                  connections={connections}
                  models={models}
                  placement="bottom"
                  align="end"
                  onChange={handleSelectReviewerModel}
                />
              ) : (
                <span className="mf-muted-note">{settingsError ? "Not loaded" : "Loading…"}</span>
              )}
            </FieldRow>

            <FieldRow
              label="Effort level"
              help="Built from the selected model's own effort levels. Higher effort spends more reasoning tokens."
            >
              {selectedModelInfo && selectedModelInfo.efforts.length > 0 && reviewerModel ? (
                <SegmentedControl
                  aria-label="Default effort level"
                  value={resolveEffort(selectedModelInfo, reviewerModel.effort) ?? ""}
                  options={effortOptions(selectedModelInfo)}
                  onChange={(effort) => handleSelectReviewerModel(modelRefFor(selectedModelInfo, effort))}
                />
              ) : (
                <span className="mf-muted-note">
                  {!settings
                    ? "—"
                    : !reviewerModel
                      ? "Choose a model first"
                      : selectedModelInfo
                        ? "No effort levels reported by this model"
                        : "This model is not in the list"}
                </span>
              )}
            </FieldRow>

            <div className="mf-divider" />

            <FieldRow
              label="Brief the files when a PR is opened"
              help="Capturing a PR never spends tokens. Re-briefing stays manual."
            >
              <Toggle
                aria-label="Brief the files when a PR is opened"
                disabled={unknown}
                checked={prereview?.auto ?? false}
                onChange={(auto) => updatePrereview({ auto })}
              />
            </FieldRow>

            <FieldRow
              label="Parallel brief calls"
              help="Files briefed at the same time. Lower if you hit rate limits."
            >
              <Stepper
                aria-label="Parallel brief calls"
                disabled={unknown}
                value={prereview?.concurrency ?? 3}
                formatValue={(v) => (unknown ? "—" : String(v))}
                min={1}
                max={8}
                onChange={(concurrency) => updatePrereview({ concurrency })}
              />
            </FieldRow>

            <FieldRow
              label="Max tokens per brief"
              help="Includes reasoning tokens. Default 16,000 so reasoning models have room before outputting JSON."
            >
              <Stepper
                aria-label="Max tokens per brief"
                disabled={unknown}
                value={prereview?.maxBriefTokens ?? 16000}
                min={2000}
                max={128000}
                step={2000}
                formatValue={(v) => (unknown ? "—" : v.toLocaleString())}
                onChange={(maxBriefTokens) => updatePrereview({ maxBriefTokens })}
              />
            </FieldRow>
          </section>
        </div>

        <div className="settings-right">
          <section className="block mf-catalogue-block" aria-label="Model catalogue">
            <div className="block-head">
              <h3>Model catalogue</h3>
              <span className="spacer" />
              {modelsQuery.data && <Badge>{models.length} {models.length === 1 ? "model" : "models"}</Badge>}
            </div>

            <SearchInput
              ref={filterRef}
              value={catalogueFilter}
              onValueChange={setCatalogueFilter}
              placeholder="Filter models…"
              aria-label="Filter models"
              shortcut="⌘F"
            />

            {modelsQuery.error && (
              <ErrorBanner
                title="Could not load models"
                message={modelsQuery.error.message}
                onRetry={() => void modelsQuery.refetch()}
              />
            )}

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
                  {!modelsQuery.data
                    ? modelsQuery.error
                      ? null
                      : "Loading models…"
                    : catalogueFilter.trim()
                      ? `No models match “${catalogueFilter.trim()}”.`
                      : connQuery.data && connections.length === 0
                        ? "Connect a host to load models."
                        : "No models returned by your hosts."}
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
                          disabled={unknown}
                          onClick={() =>
                            handleSelectReviewerModel(
                              modelRefFor(m, resolveEffort(m, isReviewer ? reviewerModel?.effort : undefined)),
                            )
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
        description={`This removes the connection and deletes its API key from ${KEY_STORE}.`}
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
        {deleteError && <ErrorBanner message={deleteError} />}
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
