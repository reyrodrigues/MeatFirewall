import { useCallback, useEffect, useMemo, useState } from "react"
import { canChat, toAppError, type Connection, type ModelInfo, type ModelRef, type Settings } from "@meatfirewall/shared"
import { useConnectionsAndModels } from "../../bridge/hooks.ts"
import { useCore } from "../../bridge/index.tsx"
import {
  Badge,
  Button,
  Disclosure,
  EmptyState,
  ErrorBanner,
  FieldRow,
  Modal,
  NoticeBanner,
  SegmentedControl,
  Stepper,
  Toggle,
  cx,
} from "../../components/index.ts"
import {
  ModelPickerPopover,
  connectionMonogram,
  effortOptions,
  modelRefFor,
  resolveEffort,
} from "../../model-picker/index.ts"
import { useSettings } from "../useSettings.ts"
import { ConnectionForm } from "./ConnectionForm.tsx"
import { cleanUpTempConnections } from "./tempConnections.ts"
import { KEY_STORE } from "../../platform.ts"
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
  const {
    connections,
    models,
    modelErrors,
    connQuery,
    modelsQuery,
    refreshing: refreshingAll,
    refreshError,
    clearRefreshError,
    refetch: refetchModelsAndConns,
    refreshAll,
  } = useConnectionsAndModels()
  const { settings, saved, error: settingsError, update, retry, dismissError, refetch: refetchSettings } = useSettings()

  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [testByConn, setTestByConn] = useState<Record<string, InlineTestStatus>>({})

  const [modalMode, setModalMode] = useState<"closed" | "add" | "edit">("closed")
  const [editingConn, setEditingConn] = useState<Connection | undefined>(undefined)
  const [deletingConn, setDeletingConn] = useState<Connection | null>(null)
  const [deleting, setDeleting] = useState(false)

  const refetchAll = useCallback(async () => {
    await Promise.all([refetchModelsAndConns(), refetchSettings()])
  }, [refetchModelsAndConns, refetchSettings])

  useEffect(() => {
    void cleanUpTempConnections(client)
  }, [client])

  const reviewerModel = settings?.reviewerModel ?? null
  const chatModel = settings?.chatModel ?? null
  const chatHosts = useMemo(() => connections.filter(canChat), [connections])
  const chatModels = useMemo(() => models.filter((m) => chatHosts.some((c) => c.id === m.connectionId)), [models, chatHosts])
  /** Set while questions go to a coding agent, which cannot answer them. */
  const silent = chatModel ? undefined : connections.find((c) => c.id === reviewerModel?.connectionId && !canChat(c))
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

  const handleSelectReviewerModel = (next: ModelRef) => {
    void update({ reviewerModel: next })
  }

  const updatePrereview = (patch: Partial<Settings["prereview"]>) => {
    void update((prev) => ({ prereview: { ...prev.prereview, ...patch } }))
  }

  const prereview = settings?.prereview
  const unknown = !settings

  const handleRefreshAll = async () => {
    await refreshAll()
    await refetchSettings()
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

  return (
    <div className={cx("mf-models-page", className)}>
      <div className="page-head">
        <h1>Models</h1>
        <p>The reviewer model writes the briefs. It also answers your questions, unless you choose another model to chat with. Keys stay in {KEY_STORE}.</p>
      </div>

      {settingsError && (
        <ErrorBanner
          title={settings ? "Could not save" : "Could not load settings"}
          message={settingsError.message}
          onRetry={() => void retry()}
          onDismiss={settings ? dismissError : undefined}
        />
      )}
      {refreshError && <ErrorBanner message={refreshError} onDismiss={clearRefreshError} />}

      <section className="block" aria-label="Model hosts">
        <div className="block-head">
          <h3>Model hosts</h3>
          <span className="spacer" />
          <Button
            size="sm"
            variant="ghost"
            loading={refreshingAll}
            onClick={() => void handleRefreshAll()}
          >
            Refresh models
          </Button>
        </div>

        {connQuery.error && (
          <ErrorBanner
            title="Could not load your hosts"
            message={connQuery.error.message}
            onRetry={() => void connQuery.refetch()}
          />
        )}

        {modelsQuery.error && (
          <ErrorBanner
            title="Could not load models"
            message={modelsQuery.error.message}
            onRetry={() => void modelsQuery.refetch()}
          />
        )}

        {!connQuery.data ? (
          !connQuery.error && <div className="mf-mp-empty">Loading your hosts…</div>
        ) : connections.length === 0 ? (
          <EmptyState
            title="No model hosts yet"
            description="Add one to choose a reviewer model. You can review without it."
          />
        ) : (
          <div className="mf-conn-list">
            {connections.map((conn) => {
              const inlineTest = testByConn[conn.id]
              const count = modelCountByConn.get(conn.id) ?? 0
              const testOk = inlineTest?.ok ?? conn.lastTest?.ok
              const testErr = inlineTest?.ok === false ? inlineTest.message : conn.lastTest?.ok === false ? conn.lastTest.message : undefined
              const modelsErr = modelErrors.find((e) => e.connectionId === conn.id && e.message !== testErr)?.message

              return (
                <div key={conn.id} className="mf-conn-item">
                  <div className="mf-conn">
                    <div className="mf-conn__icon" aria-hidden="true">
                      {connectionMonogram(conn.name)}
                    </div>
                    <div className="mf-conn__info">
                      <div className="mf-conn__name">
                        <span>{conn.name}</span>
                        {conn.kind === "cli" && <Badge>Briefs only</Badge>}
                        {conn.zdrOnly && <Badge variant="blue">Zero retention</Badge>}
                        {testOk === true && <Badge variant="green">Connected</Badge>}
                        {testOk === false && <Badge variant="red">Error</Badge>}
                      </div>
                      <div className="mf-conn__meta">
                        {conn.kind === "cli" ? "On this computer" : <code>{conn.baseUrl}</code>}
                        {" · "}
                        {modelsQuery.data ? `${count} ${count === 1 ? "model" : "models"}` : "loading models"}
                        {conn.hasKey || conn.kind === "cli" ? "" : " · no key"}
                        {inlineTest?.ok && inlineTest.latencyMs !== undefined ? ` · answered in ${inlineTest.latencyMs} ms` : ""}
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
                        aria-label={`Remove ${conn.name}`}
                        onClick={() => setDeletingConn(conn)}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                  {testErr && (
                    <div className="mf-conn__error" role="alert">
                      {testErr}
                    </div>
                  )}
                  {modelsErr && (
                    <div className="mf-conn__error" role="alert">
                      Its models could not be loaded: {modelsErr}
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
          Add a host
        </button>
      </section>

      <section className="block" aria-label="Reviewer">
        <div className="block-head">
          <h3>Reviewer</h3>
          <span className="spacer" />
          {saved && <Badge variant="green" className="mf-saved">Saved</Badge>}
        </div>

        <FieldRow
          label="Reviewer model"
          help="For new pull requests. Each remembers its own."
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
          label="Effort"
          help="More is slower and costs more."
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
                    ? "This model has no effort levels"
                    : "This model is not in the list"}
            </span>
          )}
        </FieldRow>

        <FieldRow
          label="Chat model"
          help={silent ? `${silent.name} only writes briefs. Choose another model to turn on chat and voice.` : "Answers your questions."}
        >
          {settings ? (
            <ModelPickerPopover
              title="Chat model"
              value={chatModel}
              inherit={{ label: "Same as the reviewer model", onChoose: () => void update({ chatModel: null }) }}
              connections={chatHosts}
              models={chatModels}
              placement="bottom"
              align="end"
              onChange={(next) => void update({ chatModel: next })}
            />
          ) : (
            <span className="mf-muted-note">{settingsError ? "Not loaded" : "Loading…"}</span>
          )}
        </FieldRow>

        <div className="mf-divider" />

        <FieldRow
          label="Brief the files when you open a pull request"
          help="No tokens are spent before that."
        >
          <Toggle
            aria-label="Brief the files when you open a pull request"
            disabled={unknown}
            checked={prereview?.auto ?? false}
            onChange={(auto) => updatePrereview({ auto })}
          />
        </FieldRow>

        <Disclosure summary="Limits">
          <FieldRow
            label="Files briefed at the same time"
            help="Lower it if you hit rate limits."
          >
            <Stepper
              aria-label="Files briefed at the same time"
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
            help="Includes reasoning. Too low, and briefs fail."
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
        </Disclosure>
      </section>

      <Modal
        open={modalMode !== "closed"}
        onClose={() => {
          setModalMode("closed")
          setEditingConn(undefined)
        }}
        title={modalMode === "edit" ? `Edit ${editingConn?.name ?? "host"}` : "Add a model host"}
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
        title={`Remove ${deletingConn?.name ?? "host"}?`}
        description={`This removes the host and deletes its API key from ${KEY_STORE}.`}
        footer={
          <>
            <span className="mf-form-actions__spacer" />
            <Button variant="ghost" onClick={() => setDeletingConn(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={deleting} onClick={() => void handleConfirmDelete()}>
              Remove host
            </Button>
          </>
        }
      >
        {deleteError && <ErrorBanner message={deleteError} />}
        {deletingConn && reviewerModel?.connectionId === deletingConn.id ? (
          <NoticeBanner variant="warn">
            {chatModel && chatModel.connectionId !== deletingConn.id
              ? "Your reviewer model runs on this host. Without it, no briefs are written until you choose another model."
              : "Your reviewer model runs on this host. Without it, no briefs or answers are written until you choose another model."}
          </NoticeBanner>
        ) : deletingConn && chatModel?.connectionId === deletingConn.id ? (
          <NoticeBanner variant="warn">Your chat model runs on this host. Without it, the reviewer model answers your questions.</NoticeBanner>
        ) : (
          <p className="mf-delete-copy">
            Briefs you already have are kept.
          </p>
        )}
      </Modal>
    </div>
  )
}
