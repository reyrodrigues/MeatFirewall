import { useState } from "react"
import { toAppError, type AppError, type Output } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, Modal, NoticeBanner, type BadgeVariant } from "../components/index.ts"
import type { FailedInboxItem, SettingsHostActions } from "./types.ts"
import { formatRelativeTime } from "./useSettings.ts"
import { COMPUTER } from "../platform.ts"

type AgentStatus = Output<"agents.status">["agents"][number]
type AgentName = AgentStatus["agent"]

const AGENT_LABEL: Record<AgentName, string> = {
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
}

/** What installing over the old plugin's hook takes out, per agent. */
function legacyRemoval(agent: AgentName): string {
  switch (agent) {
    case "claude-code":
      return "The old MeatFirewall hook entries in your Claude Code settings are removed."
    case "opencode":
      return "The old MeatFirewall entry in the plugins list of your OpenCode config is removed, including the model option stored in it."
    case "antigravity":
      return "The old MeatFirewall hook entries in your Antigravity plugin are removed."
  }
}

function statusBadge({ installed, detected }: AgentStatus): { label: string; variant: BadgeVariant } {
  switch (installed) {
    case "yes":
      return { label: "Installed", variant: "green" }
    case "legacy":
      return { label: "Old plugin's hook", variant: "amber" }
    case "outdated":
      return { label: "Update available", variant: "amber" }
    case "no":
      return { label: detected ? "Not installed" : `Not found on this ${COMPUTER}`, variant: "neutral" }
  }
}

export interface AgentsSettingsProps {
  failedInboxItems?: ReadonlyArray<FailedInboxItem>
  hostActions?: SettingsHostActions
}

export function AgentsSettings({ failedInboxItems, hostActions }: AgentsSettingsProps) {
  const client = useCore()
  const agentsQuery = useQuery("agents.status", {})
  const helloQuery = useQuery("core.hello", {})

  const [busyAgent, setBusyAgent] = useState<AgentName | null>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [lastCapture, setLastCapture] = useState<{ prId: string; title: string | null; agent: string } | null>(null)
  const [actionError, setActionError] = useState<AppError | null>(null)
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(new Set())
  const [replacing, setReplacing] = useState<AgentName | null>(null)

  useEvent("capture.received", (payload) => {
    setLastCapture({ prId: payload.prId, title: payload.title, agent: payload.agent })
    void agentsQuery.refetch()
  })

  const handleInstall = async (agent: AgentName) => {
    setBusyAgent(agent)
    setActionError(null)
    try {
      await client.call("agents.install", { agent })
      await agentsQuery.refetch()
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAgent(null)
    }
  }

  const handleUninstall = async (agent: AgentName) => {
    setBusyAgent(agent)
    setActionError(null)
    try {
      await client.call("agents.uninstall", { agent })
      await agentsQuery.refetch()
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setBusyAgent(null)
    }
  }

  const handleTestCapture = async () => {
    setTesting(true)
    setActionError(null)
    setTestResult(null)
    try {
      const res = await client.call("agents.testCapture", {})
      setTestResult(
        res.received
          ? {
              ok: true,
              message:
                "MeatFirewall's own hook script wrote a test event and the inbox read it. This does not show that any agent has the hook or runs it.",
            }
          : { ok: false, message: `MeatFirewall's own hook script ran, but the inbox did not read its test event. Events that could not be read are kept in ${failedDir}` },
      )
    } catch (err) {
      setActionError(toAppError(err))
    } finally {
      setTesting(false)
    }
  }

  const handleDismissFailed = async (id: string) => {
    if (hostActions?.onDismissFailedInbox) {
      await hostActions.onDismissFailedInbox(id)
    }
    setDismissedIds((prev) => new Set([...prev, id]))
  }

  const homeDir = helloQuery.data?.home ?? "~/.local/share/meatfirewall"
  const failedDir = `${homeDir.replace(/\/$/, "")}/inbox/failed/`
  /** Undefined when nobody has listed the folder: then nothing is claimed about it. */
  const visibleFailed = failedInboxItems?.filter((item) => !dismissedIds.has(item.id))
  const agents = agentsQuery.data?.agents ?? []

  return (
    <section className="settings-section" aria-label="Agents settings">
      <div className="page-head">
        <h1>Agents</h1>
        <p>Pull requests your agent opens with <code>gh pr create</code> arrive here with the session behind them, even while MeatFirewall is closed.</p>
      </div>

      {(actionError || agentsQuery.error) && (
        <ErrorBanner
          title="Something went wrong with the hooks"
          message={(actionError ?? agentsQuery.error)!.message}
          code={(actionError ?? agentsQuery.error)!.code}
          onRetry={() => void agentsQuery.refetch()}
        />
      )}

      <div className="block">
        <div className="block-head">
          <h3>Hooks</h3>
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            aria-label="Test the hook script"
            loading={testing}
            onClick={() => void handleTestCapture()}
          >
            Test
          </Button>
        </div>

        {testResult && (
          <NoticeBanner
            variant={testResult.ok ? "good" : "warn"}
            onDismiss={() => setTestResult(null)}
          >
            {testResult.message}
          </NoticeBanner>
        )}

        {lastCapture && (
          <NoticeBanner variant="info" onDismiss={() => setLastCapture(null)}>
            Just arrived from <b>{AGENT_LABEL[lastCapture.agent as AgentName] ?? lastCapture.agent}</b>: {lastCapture.title ?? lastCapture.prId}
          </NoticeBanner>
        )}

        {agentsQuery.loading && agents.length === 0 ? (
          <div className="disclosure">Checking the hooks…</div>
        ) : (
          agents.map((agent) => {
            const badge = statusBadge(agent)
            const isBusy = busyAgent === agent.agent
            const isInstalled = agent.installed === "yes"
            const needsUpgrade = agent.installed === "legacy" || agent.installed === "outdated"

            return (
              <div key={agent.agent} className="settings-item-card" data-agent={agent.agent}>
                <div className="settings-item-card__head">
                  <div className="settings-item-card__info">
                    <div className="settings-item-card__title">
                      <span>{AGENT_LABEL[agent.agent]}</span>
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                    </div>
                    {(agent.lastEventAt || (agent.installed !== "no" && agent.configPath)) && (
                      <div className="settings-item-card__meta">
                        {agent.lastEventAt && <span>Last heard from {formatRelativeTime(agent.lastEventAt)}</span>}
                        {agent.installed !== "no" && agent.configPath && <code>{agent.configPath}</code>}
                      </div>
                    )}
                  </div>
                  <div className="settings-item-card__actions">
                    {needsUpgrade ? (
                      <Button
                        variant="primary"
                        size="sm"
                        loading={isBusy}
                        onClick={() =>
                          agent.installed === "legacy" ? setReplacing(agent.agent) : void handleInstall(agent.agent)
                        }
                      >
                        {agent.installed === "legacy" ? "Replace…" : "Update"}
                      </Button>
                    ) : !isInstalled ? (
                      <Button
                        variant={agent.detected ? "primary" : "secondary"}
                        size="sm"
                        loading={isBusy}
                        onClick={() => void handleInstall(agent.agent)}
                      >
                        Install
                      </Button>
                    ) : null}
                    {agent.installed !== "no" && agent.installed !== "legacy" && (
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={isBusy}
                        onClick={() => void handleUninstall(agent.agent)}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                </div>
                {agent.error && (
                  <ErrorBanner message={agent.error} />
                )}
              </div>
            )
          })
        )}
      </div>

      {visibleFailed && visibleFailed.length > 0 && (
        <div className="block">
          <div className="block-head">
            <h3>Events that could not be read ({visibleFailed.length})</h3>
          </div>
          <p className="mf-field-row__help">
            They are kept in <code>{failedDir}</code>
          </p>
          <ul className="settings-failed-list" aria-label="Events that could not be read">
            {visibleFailed.map((item) => (
              <li key={item.id} className="settings-failed-item">
                <div className="settings-failed-item__body">
                  <div className="settings-failed-item__file">{item.filename}</div>
                  <div className="settings-failed-item__reason">{item.reason}</div>
                  <div className="settings-item-card__meta">
                    {item.agent && <span>Agent: {item.agent}</span>}
                    {item.failedAt && (
                      <>
                        {item.agent && <span>·</span>}
                        <span>{formatRelativeTime(item.failedAt)}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="settings-item-card__actions">
                  {hostActions?.onRetryFailedInbox && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void hostActions.onRetryFailedInbox?.(item.id)}
                    >
                      Retry
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleDismissFailed(item.id)}
                  >
                    Dismiss
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <Modal
        open={replacing !== null}
        onClose={() => setReplacing(null)}
        title={replacing ? `Replace the old ${AGENT_LABEL[replacing]} hook?` : ""}
        footer={
          <>
            <Button variant="ghost" onClick={() => setReplacing(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const agent = replacing!
                setReplacing(null)
                void handleInstall(agent)
              }}
            >
              Replace old hook
            </Button>
          </>
        }
      >
        {replacing && (
          <>
            <p className="mf-field-row__help">{legacyRemoval(replacing)}</p>
            <p className="mf-field-row__help">
              The new hook is installed in its place. Other hooks are not touched, and a backup of each changed file is kept in{" "}
              <code>{`${homeDir.replace(/\/$/, "")}/backups/${replacing}/`}</code>.
            </p>
          </>
        )}
      </Modal>
    </section>
  )
}
