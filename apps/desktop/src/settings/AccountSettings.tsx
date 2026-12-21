import { useState } from "react"
import { toAppError, type AppError } from "@meatfirewall/shared"
import { useCore, useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, FieldRow, NoticeBanner, Toggle } from "../components/index.ts"
import type { CloudAccountState, SettingsCapabilities, SettingsHostActions } from "./types.ts"
import { formatRelativeTime, useSettings } from "./useSettings.ts"

export interface AccountSettingsProps {
  cloudAccount?: CloudAccountState
  hostActions?: SettingsHostActions
  capabilities?: SettingsCapabilities
}

const DEFAULT_ACCOUNT: CloudAccountState = { status: "signed-out" }

export function AccountSettings({ cloudAccount = DEFAULT_ACCOUNT, hostActions, capabilities = {} }: AccountSettingsProps) {
  const canSignIn = Boolean(capabilities.cloudAccount && hostActions?.onSignIn)
  const cloud = canSignIn || Boolean(capabilities.cloudSync)
  const client = useCore()
  const toolsQuery = useQuery("tools.status", {})
  const { settings, saving, error: settingsError, update, retry } = useSettings()

  const [rechecking, setRechecking] = useState(false)
  const [toolsOverride, setToolsOverride] = useState<typeof toolsQuery.data>(undefined)
  const [actionError, setActionError] = useState<AppError | null>(null)
  const [busyAuth, setBusyAuth] = useState(false)

  const toolsData = toolsOverride ?? toolsQuery.data
  const ghTool = toolsData?.tools.find((t) => t.name === "gh")
  const ghLogin = toolsData?.ghLogin ?? null

  const handleRecheckGh = async () => {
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

  const handleSignIn = async () => {
    if (!hostActions?.onSignIn) return
    setBusyAuth(true)
    setActionError(null)
    try {
      await hostActions.onSignIn()
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAuth(false)
    }
  }

  const handleSignOut = async () => {
    if (!hostActions?.onSignOut) return
    setBusyAuth(true)
    setActionError(null)
    try {
      await hostActions.onSignOut()
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAuth(false)
    }
  }

  const handleSyncToggle = (enabled: boolean) => {
    void update({ cloud: { enabled } })
  }

  const syncEnabled = settings?.cloud.enabled ?? false
  const isSignedIn = cloudAccount.status === "signed-in"

  return (
    <section className="settings-section" aria-label="GitHub and Account settings">
      <div className="page-head">
        <h1>GitHub &amp; Account</h1>
        <p>{cloud ? "Check your local GitHub CLI sign-in and manage optional MeatFirewall Cloud." : "Check your local GitHub CLI sign-in."}</p>
      </div>

      {(actionError || toolsQuery.error || settingsError) && (
        <ErrorBanner
          title="Account status error"
          message={(actionError ?? toolsQuery.error ?? settingsError)!.message}
          code={(actionError ?? toolsQuery.error ?? settingsError)!.code}
          onRetry={() => void (settingsError ? retry() : handleRecheckGh())}
        />
      )}

      <div className="block">
        <div className="block-head">
          <h3>GitHub CLI (gh)</h3>
          {ghTool ? (
            ghTool.ok && ghLogin ? (
              <Badge variant="green">Connected as @{ghLogin}</Badge>
            ) : (
              <Badge variant="red">{ghTool.path ? "Signed out" : "Not found"}</Badge>
            )
          ) : (
            <Badge>Checking…</Badge>
          )}
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            loading={rechecking}
            onClick={() => void handleRecheckGh()}
          >
            Recheck gh
          </Button>
        </div>

        <div className="kv">
          <b>User</b>
          <span className="spacer" />
          <span className="v">{ghLogin ? `@${ghLogin}` : "Not signed in"}</span>
        </div>
        <div className="kv">
          <b>Resolved path</b>
          <span className="spacer" />
          <span className="v">{ghTool?.path ?? "Not found"}</span>
        </div>
        <div className="kv">
          <b>Version</b>
          <span className="spacer" />
          <span className="v">{ghTool?.version ?? "—"}</span>
        </div>

        {ghTool && (!ghTool.ok || !ghLogin) && (
          <NoticeBanner variant="warn" title="GitHub CLI needs attention">
            {ghTool.detail ?? "Sign in with GitHub CLI to fetch pull requests and submit reviews."} Run <code>gh auth login</code> in your terminal, then click <b>Recheck gh</b>.
          </NoticeBanner>
        )}

        <p className="mf-field-row__help">
          All GitHub reads and review submissions always go through your local <code>gh</code> binary. {cloud && " Cloud sign-in is for identity and optional sync only."}
        </p>
      </div>

      {cloud && (
      <div className="block">
        <div className="block-head">
          <h3>MeatFirewall Cloud</h3>
          {!canSignIn ? null : isSignedIn ? (
            <Badge variant="green">Signed in</Badge>
          ) : cloudAccount.status === "signing-in" ? (
            <Badge variant="amber">Signing in…</Badge>
          ) : (
            <Badge>Signed out</Badge>
          )}
        </div>

        {!canSignIn ? null : !isSignedIn ? (
          <NoticeBanner variant="info" title="Optional account">
            MeatFirewall is fully usable signed out and with cloud sync off. Sign in only if you want cross-device sync or hosted full-context links.
          </NoticeBanner>
        ) : (
          <div className="settings-item-card">
            <div className="settings-item-card__head">
              <div className="settings-item-card__info">
                <div className="settings-item-card__title">
                  <span>{cloudAccount.user?.login ?? "Signed-in account"}</span>
                  {cloudAccount.user?.email && <span className="sub">{cloudAccount.user.email}</span>}
                </div>
                <div className="settings-item-card__meta">
                  <span>Last sync: {formatRelativeTime(cloudAccount.lastSyncAt)}</span>
                </div>
              </div>
              <div className="settings-item-card__actions">
                {hostActions?.onSyncNow && syncEnabled && (
                  <Button variant="secondary" size="sm" onClick={() => void hostActions.onSyncNow?.()}>
                    Sync now
                  </Button>
                )}
                <Button variant="ghost" size="sm" loading={busyAuth} onClick={() => void handleSignOut()}>
                  Sign out
                </Button>
              </div>
            </div>
          </div>
        )}

        {canSignIn && !isSignedIn && (
          <FieldRow
            label="Sign in with GitHub"
            help="Authenticates via Neon Auth in your browser using a temporary loopback listener."
          >
            <Button
              variant="primary"
              size="sm"
              loading={busyAuth || cloudAccount.status === "signing-in"}
              onClick={() => void handleSignIn()}
            >
              Sign in with GitHub
            </Button>
          </FieldRow>
        )}

        {cloudAccount.status === "error" && cloudAccount.error && (
          <ErrorBanner title="Sign-in failed" message={cloudAccount.error} />
        )}

        <div className="settings-divider" />

        {capabilities.cloudSync && (
        <FieldRow
          label="Sync review state to MeatFirewall Cloud"
          help={
            syncEnabled && !isSignedIn
              ? "Enabled — sign in above to begin syncing PR metadata, verdicts, briefs, and chat."
              : "Off by default. Syncs PR metadata, file verdicts, briefs, and reviewer chat."
          }
        >
          <Toggle
            aria-label="Enable MeatFirewall Cloud sync"
            checked={syncEnabled}
            disabled={saving}
            onChange={handleSyncToggle}
          />
        </FieldRow>
        )}

        <div className="privacy-foot">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <rect x="4" y="10" width="16" height="10" rx="2" />
            <path d="M8 10V7a4 4 0 0 1 8 0v3" />
          </svg>
          <span>
            Privacy: Synced data is encrypted in transit and at rest, but the MeatFirewall Cloud service can technically read it. It is not end-to-end encrypted. API keys, transcripts, raw diffs, and local paths are never synced.
          </span>
        </div>
      </div>
      )}
    </section>
  )
}
