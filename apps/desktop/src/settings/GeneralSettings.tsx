import { useRef, useState } from "react"
import { toAppError, type AppError, type Output } from "@meatfirewall/shared"
import { useToolsStatus } from "../bridge/hooks.ts"
import { openLogs, useQuery } from "../bridge/index.tsx"
import { Badge, Button, Disclosure, ErrorBanner, FieldRow, NoticeBanner, Toggle } from "../components/index.ts"
import { TextField, type TextFieldHandle } from "../review/chat/index.ts"
import type { SettingsCapabilities, SettingsHostActions } from "./types.ts"
import { useSettings } from "./useSettings.ts"

type ToolName = Output<"tools.status">["tools"][number]["name"]

const TOOL_LABELS: Record<ToolName, { label: string; help: string }> = {
  gh: { label: "gh", help: "Reads pull requests and sends reviews." },
  git: { label: "git", help: "Reads the repository for chat and briefs." },
  opencode: { label: "opencode", help: "Optional. Exports the OpenCode sessions behind a pull request." },
  agy: { label: "agy", help: "Optional. Lets Antigravity write briefs." },
  claude: { label: "claude", help: "Optional. Lets Claude Code write briefs." },
  codex: { label: "codex", help: "Optional. Lets Codex write briefs." },
}

/** Missing is no problem: a review works without them. */
const OPTIONAL: ReadonlySet<ToolName> = new Set(["opencode", "agy", "claude", "codex"])

const TOOL_ORDER: ReadonlyArray<ToolName> = ["gh", "git", "opencode", "agy", "claude", "codex"]

export interface GeneralSettingsProps {
  hostActions?: SettingsHostActions
  capabilities?: SettingsCapabilities
}

export function GeneralSettings({ hostActions, capabilities = {} }: GeneralSettingsProps) {
  const { settings, saving, saved, error: settingsError, update, retry } = useSettings()
  const application = capabilities.launchAtLogin || capabilities.menuBar || capabilities.autoUpdate
  const tools = useToolsStatus()
  const helloQuery = useQuery("core.hello", {})

  const [checking, setChecking] = useState(false)
  const [actionError, setActionError] = useState<AppError | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)

  const fieldRefs = useRef<Partial<Record<ToolName, TextFieldHandle | null>>>({})
  const [drafts, setDrafts] = useState<Partial<Record<ToolName, string>>>({})

  const toolsByName = new Map((tools.data?.tools ?? []).map((t) => [t.name, t]))
  const homePath = helloQuery.data?.home ?? "~/.local/share/meatfirewall"
  const logsPath = `${homePath.replace(/\/$/, "")}/logs/`

  const recheckTools = async () => {
    setActionError(null)
    await tools.recheck()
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

  const handleRunSetup = async () => {
    setResetting(true)
    setActionError(null)
    try {
      // Not saved: the banner at the top says why.
      if (!(await update({ onboarded: false }))) return
      await hostActions?.onResetOnboarding?.()
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setResetting(false)
    }
  }

  if (!settings) {
    return (
      <section className="settings-section" aria-label="General settings">
        <div className="page-head">
          <h1>General</h1>
          {!settingsError && <p>Loading…</p>}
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
      </div>

      {(actionError || tools.recheckError || settingsError || tools.queryError) && (
        <ErrorBanner
          title="Could not save or check"
          message={(actionError ?? tools.recheckError ?? settingsError ?? tools.queryError)!.message}
          code={(actionError ?? tools.recheckError ?? settingsError ?? tools.queryError)!.code}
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
              <Badge variant="green" className="mf-saved">Saved</Badge>
            ) : null}
          </div>

          {capabilities.launchAtLogin && (
            <FieldRow label="Launch at login" help="Starts in the background.">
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
            >
              <Toggle
                aria-label="Show menu bar icon"
                checked={general.menuBar}
                onChange={(menuBar) => updateGeneral({ menuBar })}
              />
            </FieldRow>
          )}

          {capabilities.autoUpdate && (
            <FieldRow label="Automatic updates" help="Installed only when you press Restart to update.">
              <div className="settings-item-card__actions">
                {hostActions?.onCheckForUpdates && (
                  <Button variant="ghost" size="sm" loading={checking} onClick={() => void handleCheckUpdates()}>
                    Check now
                  </Button>
                )}
                {hostActions?.update && (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={hostActions.update.installing}
                    title={`Version ${hostActions.update.version} is ready. Your reviews stay as they are.`}
                    onClick={() => void hostActions.update!.install()}
                  >
                    {hostActions.update.error ? "Try again" : "Restart to update"}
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
          {hostActions?.update?.error && <ErrorBanner title="Could not update" message={hostActions.update.error} />}
        </div>
      )}

      <div className="block">
        <div className="block-head">
          <h3>Keyboard</h3>
        </div>
        <FieldRow label="Single-letter shortcuts" help="Vim-style moves in a review. Press ? there to see them all.">
          <Toggle
            aria-label="Single-letter shortcuts"
            checked={settings.keyboard.letters}
            onChange={(letters) => void update({ keyboard: { letters } })}
          />
        </FieldRow>
      </div>

      <div className="block">
        <div className="block-head">
          <h3>Command-line tools</h3>
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            loading={tools.rechecking}
            onClick={() => void recheckTools()}
          >
            Check again
          </Button>
        </div>

        <div className="settings-tools">
        {TOOL_ORDER.map((name) => {
          const info = toolsByName.get(name)
          const meta = TOOL_LABELS[name]
          // "Not found" is what the badge says.
          const detail = info?.detail === "Not found" ? null : info?.detail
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
                        <Badge variant={OPTIONAL.has(name) ? "neutral" : "red"}>{info.path ? "Problem" : "Not found"}</Badge>
                      )
                    ) : (
                      <Badge>Checking…</Badge>
                    )}
                  </div>
                  <div className="mf-field-row__help">{meta.help}</div>
                  {(info?.path || detail) && (
                    <div className="settings-item-card__meta">
                      {info?.path && <code>{info.path}</code>}
                      {info?.version && <span>{info.version}</span>}
                      {detail && <span>{detail}</span>}
                    </div>
                  )}
                </div>
              </div>

              <Disclosure summary="Use another path" open={Boolean(savedOverride)}>
              <div className="settings-inline-form">
                <div className="settings-inline-form__field">
                  <TextField
                    ref={(el) => {
                      fieldRefs.current[name] = el
                    }}
                    draftKey={`settings.general.toolPath.${name}`}
                    initialValue={savedOverride}
                    aria-label={`Path of ${name}`}
                    placeholder="Found automatically"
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
                    Find automatically
                  </Button>
                )}
              </div>
              </Disclosure>
            </div>
          )
        })}
        </div>
      </div>

      <div className="block">
        <div className="block-head">
          <h3>Setup and logs</h3>
        </div>

        <FieldRow
          label="Logs"
          help={`${logsPath}, with secrets removed`}
        >
          <Button variant="secondary" size="sm" onClick={() => void handleOpenLogs()}>
            Open logs
          </Button>
        </FieldRow>

        <div className="settings-divider" />

        <FieldRow
          label="Setup"
          help="Nothing you saved is deleted."
        >
          <Button variant="secondary" size="sm" loading={resetting} onClick={() => void handleRunSetup()}>
            Run setup again
          </Button>
        </FieldRow>
      </div>

    </section>
  )
}
