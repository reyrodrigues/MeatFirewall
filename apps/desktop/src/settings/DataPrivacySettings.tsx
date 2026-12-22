import { useRef, useState } from "react"
import { toAppError, type AppError } from "@meatfirewall/shared"
import { useCore, useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, FieldRow, Modal, NoticeBanner } from "../components/index.ts"
import { TextField, type TextFieldHandle } from "../review/chat/index.ts"
import type { CloudAccountState, SettingsCapabilities, SettingsHostActions, StorageBreakdown } from "./types.ts"
import { formatBytes, useSettings } from "./useSettings.ts"
import { COMPUTER, KEY_STORE } from "../platform.ts"

export interface DataPrivacySettingsProps {
  storage?: StorageBreakdown | null
  cloudAccount?: CloudAccountState
  hostActions?: SettingsHostActions
  capabilities?: SettingsCapabilities
}

const DELETE_CONFIRM_WORD = "DELETE"

export function DataPrivacySettings({ storage: givenStorage, cloudAccount, hostActions, capabilities = {} }: DataPrivacySettingsProps) {
  const client = useCore()
  const usageQuery = useQuery("data.usage", {})
  const usage = usageQuery.data
  // The caches are inside the database, so they are not added to the total.
  const storage: StorageBreakdown | null =
    givenStorage ??
    (usage
      ? {
          totalBytes: usage.databaseBytes + usage.logsBytes + usage.legacyBytes,
          appDbBytes: usage.databaseBytes,
          cacheBytes: usage.cacheBytes,
          logsBytes: usage.logsBytes,
          legacyBytes: usage.legacyBytes,
        }
      : null)
  const exportData = capabilities.exportData ? hostActions?.onExportData : undefined
  const importData = capabilities.importData ? hostActions?.onImportData : undefined
  const deleteCloud = capabilities.cloudAccount ? hostActions?.onDeleteCloudData : undefined
  const cloud = Boolean(capabilities.cloudAccount || capabilities.cloudSync)
  const helloQuery = useQuery("core.hello", {})
  const { update } = useSettings()

  const [busyAction, setBusyAction] = useState<"cache" | "export" | "import" | "delete" | null>(null)
  const [notice, setNotice] = useState<{ variant: "good" | "info" | "warn"; text: string } | null>(null)
  const [actionError, setActionError] = useState<AppError | null>(null)

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [confirmText, setConfirmText] = useState("")
  const confirmFieldRef = useRef<TextFieldHandle>(null)

  const homePath = usage?.home ?? helloQuery.data?.home ?? "~/.local/share/meatfirewall/"

  const run = async (action: "cache" | "export" | "import", job: () => Promise<string>) => {
    setBusyAction(action)
    setActionError(null)
    setNotice(null)
    try {
      setNotice({ variant: "good", text: await job() })
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleClearCaches = () =>
    run("cache", async () => {
      const res = hostActions?.onClearCaches ? await hostActions.onClearCaches() : await client.call("data.clearCaches", {})
      await usageQuery.refetch()
      const freed = res && typeof res.freedBytes === "number" ? ` (${formatBytes(res.freedBytes)} freed)` : ""
      return `Local GitHub and touch caches cleared${freed}.`
    })

  const handleExport = () => run("export", async () => (await exportData!(), "Local review data exported."))
  const handleImport = () => run("import", async () => (await importData!(), "Review data imported."))

  const openDeleteModal = () => {
    setConfirmText("")
    setDeleteOpen(true)
  }

  const closeDeleteModal = () => {
    setDeleteOpen(false)
    setConfirmText("")
    confirmFieldRef.current?.clear()
  }

  const handleConfirmDelete = async () => {
    if (confirmText.trim() !== DELETE_CONFIRM_WORD || !deleteCloud) return
    setBusyAction("delete")
    setActionError(null)
    try {
      await deleteCloud()
      const syncOff = await update({ cloud: { enabled: false } })
      closeDeleteModal()
      setNotice(
        syncOff
          ? { variant: "good", text: "Cloud account and synced data deleted. Cloud sync has been turned off." }
          : { variant: "warn", text: "Cloud account and synced data deleted, but cloud sync could not be turned off. Turn it off in GitHub & Account." },
      )
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const canDelete = confirmText.trim() === DELETE_CONFIRM_WORD && busyAction !== "delete"

  return (
    <section className="settings-section" aria-label="Data and Privacy settings">
      <div className="page-head">
        <h1>Data &amp; Privacy</h1>
        <p>{cloud ? `Where your data is kept, and what stays on your ${COMPUTER} and what syncs.` : `Where your data is kept on this ${COMPUTER}.`}</p>
      </div>

      {actionError && (
        <ErrorBanner
          title="Data action failed"
          message={actionError.message}
          code={actionError.code}
          onDismiss={() => setActionError(null)}
        />
      )}

      {notice && (
        <NoticeBanner variant={notice.variant} onDismiss={() => setNotice(null)}>
          {notice.text}
        </NoticeBanner>
      )}

      <div className="block">
        <div className="block-head">
          <h3>Local data folder</h3>
          {storage && <Badge>{formatBytes(storage.totalBytes)} total</Badge>}
          <span className="spacer" />
          {hostActions?.onOpenDataFolder && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void hostActions.onOpenDataFolder?.(homePath)}
            >
              Reveal in Finder
            </Button>
          )}
        </div>

        <div className="disclosure">
          <span>Data home</span>
          <code>{homePath}</code>
        </div>

        {storage ? (
          <div>
            <div className="kv">
              <b>SQLite database (app.db)</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.appDbBytes)}</span>
            </div>
            <div className="kv">
              <b>of which caches</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.cacheBytes)}</span>
            </div>
            <div className="kv">
              <b>Rotating logs</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.logsBytes)}</span>
            </div>
            {storage.legacyBytes !== undefined && (
              <div className="kv">
                <b>Legacy plugin folders (read-only)</b>
                <span className="spacer" />
                <span className="v">{formatBytes(storage.legacyBytes)}</span>
              </div>
            )}
          </div>
        ) : usageQuery.error ? (
          <ErrorBanner title="Could not read the sizes" message={usageQuery.error.message} onRetry={() => void usageQuery.refetch()} />
        ) : (
          <p className="mf-field-row__help">Measuring…</p>
        )}

        <p className="mf-field-row__help">
          Folders from the old plugin (<code>prs/</code>, <code>sessions/</code>, <code>cache/</code>, <code>touches/</code>) are read and never modified.
        </p>

        <div className="settings-divider" />

        <FieldRow
          label="Clear local caches"
          help="Removes cached GitHub responses, model lists and file-touch indexes. Your verdicts, briefs, and chat history are kept."
        >
          <Button variant="secondary" size="sm" loading={busyAction === "cache"} onClick={() => void handleClearCaches()}>
            Clear caches
          </Button>
        </FieldRow>

        {(exportData || importData) && (
          <FieldRow
            label="Back up review data"
            help="PR reviews, verdicts and settings. API keys are never exported."
          >
            <div className="settings-item-card__actions">
              {exportData && (
                <Button variant="secondary" size="sm" loading={busyAction === "export"} onClick={() => void handleExport()}>
                  Export…
                </Button>
              )}
              {importData && (
                <Button variant="secondary" size="sm" loading={busyAction === "import"} onClick={() => void handleImport()}>
                  Import…
                </Button>
              )}
            </div>
          </FieldRow>
        )}
      </div>

      <div className="block">
        <div className="block-head">
          <h3>What is stored where</h3>
        </div>

        <div className="settings-storage-grid">
          <div className="settings-storage-col">
            <h4>Stored locally</h4>
            <ul>
              <li><code>app.db</code> (PRs, verdicts, briefs, chat, settings)</li>
              <li><code>inbox/</code> &amp; <code>inbox/failed/</code> hook events</li>
              <li><code>logs/</code> (secrets redacted)</li>
              <li>Legacy plugin data (read-only)</li>
            </ul>
          </div>

          {cloud && (
          <div className="settings-storage-col">
            <h4>Synced to Cloud (optional)</h4>
            <ul>
              <li>PR metadata &amp; review verdicts</li>
              <li>File &amp; chunk briefs</li>
              <li>Reviewer chat messages</li>
              <li>Published full-context snapshots (when requested)</li>
            </ul>
          </div>
          )}

          <div className="settings-storage-col">
            <h4>Never synced</h4>
            <ul>
              <li>LLM API keys (only in {KEY_STORE})</li>
              <li>Raw agent transcripts</li>
              <li>Raw git diffs</li>
              <li>Local filesystem paths &amp; autopilot position</li>
            </ul>
          </div>
        </div>
      </div>

      {deleteCloud && (
      <div className="block settings-danger-block">
        <div className="block-head">
          <h3>Delete cloud data &amp; account</h3>
          {cloudAccount?.status === "signed-in" && cloudAccount.user?.login && (
            <Badge variant="red">@{cloudAccount.user.login}</Badge>
          )}
        </div>

        <FieldRow
          label="Permanently delete cloud data"
          help={`Deletes your MeatFirewall Cloud account, synced review state, and revokes all hosted context links. Local data on this ${COMPUTER} is not removed.`}
        >
          <Button variant="danger" size="sm" onClick={openDeleteModal}>
            Delete cloud data…
          </Button>
        </FieldRow>
      </div>
      )}

      <Modal
        open={deleteOpen}
        onClose={closeDeleteModal}
        title="Delete cloud data and account?"
        description={`This permanently deletes all synced PRs, briefs, chat messages, and revokes hosted context links in MeatFirewall Cloud. Your local data on this ${COMPUTER} stays intact.`}
        footer={
          <>
            <Button variant="ghost" size="md" onClick={closeDeleteModal}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="md"
              disabled={!canDelete}
              loading={busyAction === "delete"}
              onClick={() => void handleConfirmDelete()}
            >
              Delete permanently
            </Button>
          </>
        }
      >
        <div className="settings-section">
          <p className="mf-field-row__help">
            Type <code>{DELETE_CONFIRM_WORD}</code> below to confirm permanent deletion.
          </p>
          <TextField
            ref={confirmFieldRef}
            draftKey="settings.privacy.deleteConfirm"
            aria-label="Type DELETE to confirm cloud deletion"
            placeholder={DELETE_CONFIRM_WORD}
            rows={1}
            maxHeight={48}
            className="settings-textfield"
            onValueChange={setConfirmText}
            onSubmit={() => {
              if (canDelete) void handleConfirmDelete()
            }}
          />
        </div>
      </Modal>
    </section>
  )
}
