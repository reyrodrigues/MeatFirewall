import { useRef, useState } from "react"
import { toAppError, type AppError, type Output } from "@meatfirewall/shared"
import { openLogs, useCore, useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, FieldRow, Modal, NoticeBanner, Toggle } from "../components/index.ts"
import { TextField, type TextFieldHandle } from "../review/chat/index.ts"
import type { SettingsCapabilities, SettingsHostActions } from "./types.ts"
import { useSettings } from "./useSettings.ts"
import { isWindows } from "../platform.ts"

type ToolName = Output<"tools.status">["tools"][number]["name"]

const TOOL_LABELS: Record<ToolName, { label: string; help: string }> = {
  gh: { label: "gh (GitHub CLI)", help: "Required to fetch pull requests, diffs, and submit reviews." },
  git: { label: "git", help: "Used for read-only repo tools and commit resolution." },
  opencode: { label: "opencode", help: "Optional. Needed only to export OpenCode sessions attached to a PR." },
  agy: { label: "agy (Antigravity)", help: "Optional. Used for Antigravity capture and session tooling." },
}

const TOOL_ORDER: ReadonlyArray<ToolName> = ["gh", "git", "opencode", "agy"]

export interface GeneralSettingsProps {
  hostActions?: SettingsHostActions
  capabilities?: SettingsCapabilities
}

export function GeneralSettings({ hostActions, capabilities = {} }: GeneralSettingsProps) {
  const client = useCore()
  const { settings, saving, saved, error: settingsError, update, retry, dismissError } = useSettings()
  const application = capabilities.launchAtLogin || capabilities.menuBar || capabilities.autoUpdate
  const toolsQuery = useQuery("tools.status", {})
  const helloQuery = useQuery("core.hello", {})

  const [toolsOverride, setToolsOverride] = useState<Output<"tools.status"> | undefined>(undefined)
  const [checking, setChecking] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [actionError, setActionError] = useState<AppError | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetting, setResetting] = useState(false)

  const fieldRefs = useRef<Partial<Record<ToolName, TextFieldHandle | null>>>({})
  const [drafts, setDrafts] = useState<Partial<Record<ToolName, string>>>({})

  const toolsData = toolsOverride ?? toolsQuery.data
  const toolsByName = new Map((toolsData?.tools ?? []).map((t) => [t.name, t]))
  const homePath = helloQuery.data?.home ?? "~/.local/share/meatfirewall"
  const logsPath = `${homePath.replace(/\/$/, "")}/logs/`

  const recheckTools = async () => {
    setRechecking(true)
    setActionError(null)
    try {
      const res = await client.call("tools.status", { recheck: true })
      setToolsOverride(res)
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setRechecking(false)
    }
  }

  const handleSaveToolPath = async (name: ToolName, rawValue?: string) => {
    if (!settings) return
    const nextValue = (rawValue ?? fieldRefs.current[name]?.getValue() ?? drafts[name] ?? "").trim()
    const updated = await update((prev) => {
      const nextPaths = { ...prev.toolPaths }
      if (nextValue) nextPaths[name] = nextValue
      else delete nextPaths[name]
      return { toolPaths: nextPaths }
    })
    if (updated) {
      await recheckTools()
    }
  }

  const handleClearToolPath = async (name: ToolName) => {
    if (!settings) return
    fieldRefs.current[name]?.clear()
    setDrafts((d) => ({ ...d, [name]: "" }))
    const updated = await update((prev) => {
      const nextPaths = { ...prev.toolPaths }
      delete nextPaths[name]
      return { toolPaths: nextPaths }
    })
    if (updated) {
      await recheckTools()
    }
  }

  const handleOpenLogs = async () => {
    setActionError(null)
    try {
      if (hostActions?.onOpenLogs) await hostActions.onOpenLogs(logsPath)
      else await openLogs()
    } catch (err) {
      setActionError(toAppError(err))
    }
  }

  const handleCheckUpdates = async () => {
    setChecking(true)
    setActionError(null)
    try {
      setNotice(await hostActions!.onCheckForUpdates!())
    } catch (err) {
      setNotice(null)
      setActionError(toAppError(err))
    } finally {
      setChecking(false)
    }
  }

  const handleConfirmResetOnboarding = async () => {
    setResetting(true)
    setActionError(null)
    try {
      // Not saved: the dialog stays open and says why.
      if (!(await update({ onboarded: false }))) return
      await hostActions?.onResetOnboarding?.()
      setResetOpen(false)
      setNotice("The setup is open again.")
    } catch (err) {
      setActionError(toAppError(err))
      setResetOpen(false)
    } finally {
      setResetting(false)
    }
  }

  const closeReset = () => {
    setResetOpen(false)
    dismissError()
  }

  if (!settings) {
    return (
      <section className="settings-section" aria-label="General settings">
        <div className="page-head">
          <h1>General</h1>
          {!settingsError && <p>Loading general settings…</p>}
        </div>
        {settingsError && (
          <ErrorBanner title="Could not load general settings" message={settingsError.message} onRetry={() => void retry()} />
        )}
      </section>
    )
  }

  const { general, toolPaths } = settings

  const updateGeneral = (patch: Partial<typeof general>) => {
    void update((prev) => ({ general: { ...prev.general, ...patch } }))
  }

  return (
    <section className="settings-section" aria-label="General settings">
      <div className="page-head">
        <h1>General</h1>
        <p>{application ? "Updates, keyboard, external tools and diagnostics." : "Keyboard, external tools and diagnostics."}</p>
      </div>

      {(actionError || settingsError || toolsQuery.error) && (
        <ErrorBanner
          title="General settings error"
          message={(actionError ?? settingsError ?? toolsQuery.error)!.message}
          code={(actionError ?? settingsError ?? toolsQuery.error)!.code}
          onRetry={() => void (settingsError ? retry().then((ok) => (ok ? recheckTools() : undefined)) : recheckTools())}
        />
      )}

      {notice && (
        <NoticeBanner variant="info" onDismiss={() => setNotice(null)}>
          {notice}
        </NoticeBanner>
      )}

      {application && (
        <div className="block">
          <div className="block-head">
            <h3>Application</h3>
            <span className="spacer" />
            {saving ? (
              <Badge variant="amber">Saving…</Badge>
            ) : saved ? (
              <Badge variant="green">Saved</Badge>
            ) : null}
          </div>

          {capabilities.launchAtLogin && (
            <FieldRow label="Launch at login" help="Start MeatFirewall in the background when you sign in to macOS.">
              <Toggle
                aria-label="Launch at login"
                checked={general.launchAtLogin}
                onChange={(launchAtLogin) => updateGeneral({ launchAtLogin })}
              />
            </FieldRow>
          )}

          {capabilities.menuBar && (
            <FieldRow
              label="Show menu bar icon"
              help="Keep a MeatFirewall icon in the macOS menu bar for quick access and capture counts."
            >
              <Toggle
                aria-label="Show menu bar icon"
                checked={general.menuBar}
                onChange={(menuBar) => updateGeneral({ menuBar })}
              />
            </FieldRow>
          )}

          {capabilities.autoUpdate && (
            <FieldRow label="Automatic updates" help="Download new versions in the background. They are installed when you press Restart to update.">
              <div className="settings-item-card__actions">
                {hostActions?.onCheckForUpdates && (
                  <Button variant="ghost" size="sm" loading={checking} onClick={() => void handleCheckUpdates()}>
                    Check now
                  </Button>
                )}
                <Toggle
                  aria-label="Automatic updates"
                  checked={general.autoUpdate}
                  onChange={(autoUpdate) => updateGeneral({ autoUpdate })}
                />
              </div>
            </FieldRow>
          )}
        </div>
      )}

      <div className="block">
        <div className="block-head">
          <h3>Keyboard</h3>
        </div>
        <FieldRow label="Single-letter shortcuts" help="Move through a review as in vim: j and k for lines, J and K for files. Hold v to talk. Press ? in the review for the whole list.">
          <Toggle
            aria-label="Single-letter shortcuts"
            checked={settings.keyboard.letters}
            onChange={(letters) => void update({ keyboard: { letters } })}
          />
        </FieldRow>
      </div>

      <div className="block">
        <div className="block-head">
          <h3>External tools</h3>
          <span className="sub">{isWindows ? "Resolved from override → PATH → the usual folders" : "Resolved from override → login shell PATH → Homebrew / local bin"}</span>
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            loading={rechecking}
            onClick={() => void recheckTools()}
          >
            Recheck tools
          </Button>
        </div>

        {TOOL_ORDER.map((name) => {
          const info = toolsByName.get(name)
          const meta = TOOL_LABELS[name]
          const savedOverride = toolPaths[name] ?? ""
          const draft = drafts[name] ?? savedOverride
          const dirty = draft.trim() !== savedOverride

          return (
            <div key={name} className="settings-item-card" data-tool={name}>
              <div className="settings-item-card__head">
                <div className="settings-item-card__info">
                  <div className="settings-item-card__title">
                    <span>{meta.label}</span>
                    {info ? (
                      info.ok ? (
                        <Badge variant="green">Found</Badge>
                      ) : (
                        <Badge variant="red">{info.path ? "Issue" : "Not found"}</Badge>
                      )
                    ) : (
                      <Badge>Checking…</Badge>
                    )}
                    {info?.version && <Badge>{info.version}</Badge>}
                  </div>
                  <div className="settings-item-card__meta">
                    <span>Resolved:</span>
                    <code>{info?.path ?? "Not found"}</code>
                    {info?.detail && (
                      <>
                        <span>·</span>
                        <span>{info.detail}</span>
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="mf-field-row__help">{meta.help}</div>

              <div className="settings-inline-form">
                <div className="settings-inline-form__field">
                  <TextField
                    ref={(el) => {
                      fieldRefs.current[name] = el
                    }}
                    draftKey={`settings.general.toolPath.${name}`}
                    initialValue={savedOverride}
                    aria-label={`Override path for ${name}`}
                    placeholder={`Auto-detect (${info?.path ?? `/opt/homebrew/bin/${name}`})`}
                    rows={1}
                    maxHeight={48}
                    className="settings-textfield"
                    onValueChange={(text) => setDrafts((d) => ({ ...d, [name]: text }))}
                    onSubmit={(text) => void handleSaveToolPath(name, text)}
                  />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!dirty || saving}
                  onClick={() => void handleSaveToolPath(name)}
                >
                  Save
                </Button>
                {savedOverride && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => void handleClearToolPath(name)}
                  >
                    Clear
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      <div className="block">
        <div className="block-head">
          <h3>Diagnostics &amp; setup</h3>
        </div>

        <FieldRow
          label="Application logs"
          help={`Logs are kept in ${logsPath} with secrets removed.`}
        >
          <Button variant="secondary" size="sm" onClick={() => void handleOpenLogs()}>
            Open logs
          </Button>
        </FieldRow>

        <div className="settings-divider" />

        <FieldRow
          label="Reset onboarding"
          help="Go through connecting GitHub and choosing a model again. Nothing you saved is deleted."
        >
          <Button variant="secondary" size="sm" onClick={() => setResetOpen(true)}>
            Reset onboarding…
          </Button>
        </FieldRow>
      </div>

      <Modal
        open={resetOpen}
        onClose={closeReset}
        title="Reset onboarding?"
        description="The setup opens again: first GitHub, then the reviewer model. Your connections, keys and reviews stay as they are."
        footer={
          <>
            <Button variant="ghost" size="md" onClick={closeReset}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={resetting}
              onClick={() => void handleConfirmResetOnboarding()}
            >
              Confirm reset
            </Button>
          </>
        }
      >
        <p className="mf-field-row__help">
          Current onboarding state: <b>{settings.onboarded ? "Completed" : "Not completed"}</b>.
        </p>
        {settingsError && <ErrorBanner title="Could not reset onboarding" message={settingsError.message} />}
      </Modal>
    </section>
  )
}
