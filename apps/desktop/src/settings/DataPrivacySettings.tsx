import { useState } from "react"
import { toAppError, type AppError } from "@meatfirewall/shared"
import { useCore, useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, FieldRow, NoticeBanner } from "../components/index.ts"
import type { SettingsCapabilities, SettingsHostActions, StorageBreakdown } from "./types.ts"
import { formatBytes } from "./useSettings.ts"
import { COMPUTER, KEY_STORE } from "../platform.ts"

export interface DataPrivacySettingsProps {
  storage?: StorageBreakdown | null
  hostActions?: SettingsHostActions
  capabilities?: SettingsCapabilities
}

export function DataPrivacySettings({ storage: givenStorage, hostActions, capabilities = {} }: DataPrivacySettingsProps) {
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
  const helloQuery = useQuery("core.hello", {})

  const [busyAction, setBusyAction] = useState<"cache" | "export" | "import" | null>(null)
  const [notice, setNotice] = useState<{ variant: "good" | "info" | "warn"; text: string } | null>(null)
  const [actionError, setActionError] = useState<AppError | null>(null)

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
      return `Caches cleared${freed}.`
    })

  const handleExport = () => run("export", async () => (await exportData!(), "Local review data exported."))
  const handleImport = () => run("import", async () => (await importData!(), "Review data imported."))

  return (
    <section className="settings-section" aria-label="Data and Privacy settings">
      <div className="page-head">
        <h1>Data &amp; Privacy</h1>
        <p>Your data is kept on this {COMPUTER}, and API keys only in {KEY_STORE}. Nothing is sent to a MeatFirewall service.</p>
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
          <h3>Data folder</h3>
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
          <code>{homePath}</code>
        </div>

        {storage ? (
          <div>
            <div className="kv">
              <b>Database</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.appDbBytes)}</span>
            </div>
            <div className="kv">
              <b>Caches, inside the database</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.cacheBytes)}</span>
            </div>
            <div className="kv">
              <b>Logs, with secrets removed</b>
              <span className="spacer" />
              <span className="v">{formatBytes(storage.logsBytes)}</span>
            </div>
            {storage.legacyBytes !== undefined && storage.legacyBytes > 0 && (
              <div className="kv">
                <b>Folders of the old plugin, read but never changed</b>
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

        <div className="settings-divider" />

        <FieldRow
          label="Clear caches"
          help="Verdicts, briefs and chats are kept."
        >
          <Button variant="secondary" size="sm" loading={busyAction === "cache"} onClick={() => void handleClearCaches()}>
            Clear caches
          </Button>
        </FieldRow>

        {(exportData || importData) && (
          <FieldRow
            label="Back up review data"
            help="Reviews, verdicts and settings. Never API keys."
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
    </section>
  )
}
