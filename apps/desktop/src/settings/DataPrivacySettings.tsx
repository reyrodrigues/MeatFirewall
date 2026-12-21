import { useRef, useState } from "react"
import { toAppError, type AppError } from "@meatfirewall/shared"
import { useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, FieldRow, Modal, NoticeBanner } from "../components/index.ts"
import { TextField, type TextFieldHandle } from "../review/chat/index.ts"
import type { CloudAccountState, SettingsHostActions, StorageBreakdown } from "./types.ts"
import { formatBytes, useSettings } from "./useSettings.ts"

export interface DataPrivacySettingsProps {
  storage?: StorageBreakdown | null
  cloudAccount?: CloudAccountState
  hostActions?: SettingsHostActions
}

const DELETE_CONFIRM_WORD = "DELETE"

export function DataPrivacySettings({ storage, cloudAccount, hostActions }: DataPrivacySettingsProps) {
  const helloQuery = useQuery("core.hello", {})
  const { update } = useSettings()

  const [busyAction, setBusyAction] = useState<"cache" | "export" | "import" | "delete" | null>(null)
  const [notice, setNotice] = useState<{ variant: "good" | "info" | "warn"; text: string } | null>(null)
  const [actionError, setActionError] = useState<AppError | null>(null)

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [confirmText, setConfirmText] = useState("")
  const confirmFieldRef = useRef<TextFieldHandle>(null)

  const homePath = helloQuery.data?.home ?? "~/.local/share/meatfirewall/"

  const handleClearCaches = async () => {
    setBusyAction("cache")
    setActionError(null)
    setNotice(null)
    try {
      if (hostActions?.onClearCaches) {
        const res = await hostActions.onClearCaches()
        const freed = res && typeof res.freedBytes === "number" ? ` (${formatBytes(res.freedBytes)} freed)` : ""
        setNotice({ variant: "good", text: `Local GitHub and touch caches cleared${freed}.` })
      } else {
        setNotice({
          variant: "info",
          text: "Cache clearing is ready for host wiring (no storage.clearCaches RPC in contract yet).",
        })
      }
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleExport = async () => {
    setBusyAction("export")
    setActionError(null)
    setNotice(null)
    try {
      if (hostActions?.onExportData) {
        await hostActions.onExportData()
        setNotice({ variant: "good", text: "Local review data exported." })
      } else {
        setNotice({ variant: "info", text: "Export dialog will open once wired to the Tauri host shell." })
      }
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAction(null)
    }
  }

  const handleImport = async () => {
    setBusyAction("import")
    setActionError(null)
    setNotice(null)
    try {
      if (hostActions?.onImportData) {
        await hostActions.onImportData()
        setNotice({ variant: "good", text: "Review data imported." })
      } else {
        setNotice({ variant: "info", text: "Import dialog will open once wired to the Tauri host shell." })
      }
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAction(null)
    }
  }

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
    if (confirmText.trim() !== DELETE_CONFIRM_WORD) return
    setBusyAction("delete")
    setActionError(null)
    try {
      if (hostActions?.onDeleteCloudData) {
        await hostActions.onDeleteCloudData()
      }
      await update({ cloud: { enabled: false } })
      closeDeleteModal()
      setNotice({
        variant: "good",
        text: hostActions?.onDeleteCloudData
          ? "Cloud account and synced data deleted. Cloud sync has been turned off."
          : "Cloud sync turned off. Connect DELETE /v1/me in the host shell to remove remote records.",
      })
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
        <p>Inspect local storage, manage caches and backups, and review what stays on your Mac vs. what syncs.</p>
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
          <span className="spacer" />
          <span>Override with <code>MEATFIREWALL_HOME</code></span>
        </div>

        {storage ? (
          <div>
            <div className="kv">
              <b>SQLite database (app.db)</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.appDbBytes)}</span>
            </div>
            <div className="kv">
              <b>Caches (GitHub &amp; file touches)</b>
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
        ) : (
          <p className="mf-field-row__help">
            Storage size breakdown will populate once the host storage inspection command is wired. Legacy plugin folders (<code>prs/</code>, <code>sessions/</code>, <code>cache/</code>, <code>touches/</code>) are read-only and never modified.
          </p>
        )}

        <div className="settings-divider" />

        <FieldRow
          label="Clear local caches"
          help="Removes cached GitHub responses and computed file-touch indexes. Your verdicts, briefs, and chat history are kept."
        >
          <Button
            variant="secondary"
            size="sm"
            loading={busyAction === "cache"}
            onClick={() => void handleClearCaches()}
          >
            Clear caches
          </Button>
        </FieldRow>

        <FieldRow
          label="Export &amp; import review data"
          help="Back up or restore local PR reviews, verdicts, and settings. API keys in the macOS Keychain are never exported."
        >
          <div className="settings-item-card__actions">
            <Button
              variant="secondary"
              size="sm"
              loading={busyAction === "export"}
              onClick={() => void handleExport()}
            >
              Export…
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={busyAction === "import"}
              onClick={() => void handleImport()}
            >
              Import…
            </Button>
          </div>
        </FieldRow>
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

          <div className="settings-storage-col">
            <h4>Synced to Cloud (optional)</h4>
            <ul>
              <li>PR metadata &amp; review verdicts</li>
              <li>File &amp; chunk briefs</li>
              <li>Reviewer chat messages</li>
              <li>Published full-context snapshots (when requested)</li>
            </ul>
          </div>

          <div className="settings-storage-col">
            <h4>Never synced</h4>
            <ul>
              <li>LLM API keys (macOS Keychain only)</li>
              <li>Raw agent transcripts</li>
              <li>Raw git diffs</li>
              <li>Local filesystem paths &amp; autopilot position</li>
            </ul>
          </div>
        </div>
      </div>

      <div className="block settings-danger-block">
        <div className="block-head">
          <h3>Delete cloud data &amp; account</h3>
          {cloudAccount?.status === "signed-in" && cloudAccount.user?.login && (
            <Badge variant="red">@{cloudAccount.user.login}</Badge>
          )}
        </div>

        <FieldRow
          label="Permanently delete cloud data"
          help="Deletes your MeatFirewall Cloud account, synced review state, and revokes all hosted context links (DELETE /v1/me). Local data on this Mac is not removed."
        >
          <Button variant="danger" size="sm" onClick={openDeleteModal}>
            Delete cloud data…
          </Button>
        </FieldRow>
      </div>

      <Modal
        open={deleteOpen}
        onClose={closeDeleteModal}
        eyebrow="Danger zone"
        title="Delete cloud data and account?"
        description="This permanently deletes all synced PRs, briefs, chat messages, and revokes hosted context links in MeatFirewall Cloud. Your local data on this Mac stays intact."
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
