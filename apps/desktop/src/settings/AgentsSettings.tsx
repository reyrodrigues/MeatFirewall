import { useState } from "react"
import { toAppError, type AppError, type Output } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { Badge, Button, ErrorBanner, Modal, NoticeBanner, type BadgeVariant } from "../components/index.ts"
import type { FailedInboxItem, SettingsHostActions } from "./types.ts"
import { formatRelativeTime } from "./useSettings.ts"

type AgentStatus = Output<"agents.status">["agents"][number]
type AgentName = AgentStatus["agent"]

const AGENT_META: Record<AgentName, { label: string; description: string }> = {
  "claude-code": {
    label: "Claude Code",
    description: "Installs the POSIX hook script into Claude Code settings to capture session starts and gh pr create.",
  },
  opencode: {
    label: "OpenCode",
    description: "Installs a dependency-free OpenCode shim that writes PR capture events to the local inbox.",
  },
  antigravity: {
    label: "Antigravity",
    description: "Installs the capture hook for Antigravity (always exits 0 and prints {} so agent runs are never blocked).",
  },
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

function statusBadge(installed: AgentStatus["installed"]): { label: string; variant: BadgeVariant } {
  switch (installed) {
    case "yes":
      return { label: "Installed", variant: "green" }
    case "legacy":
      return { label: "Legacy hook", variant: "amber" }
    case "outdated":
      return { label: "Outdated", variant: "amber" }
    case "no":
      return { label: "Not installed", variant: "neutral" }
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
          : { ok: false, message: "MeatFirewall's own hook script ran, but the inbox did not read its test event." },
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
        <p>Manage capture hooks for coding agents. Hooks drop lightweight events into your local inbox without requiring MeatFirewall to be open.</p>
      </div>

      {(actionError || agentsQuery.error) && (
        <ErrorBanner
          title="Agent hook error"
          message={(actionError ?? agentsQuery.error)!.message}
          code={(actionError ?? agentsQuery.error)!.code}
          onRetry={() => void agentsQuery.refetch()}
        />
      )}

      <div className="block">
        <div className="block-head">
          <h3>Agent capture hooks</h3>
          {agentsQuery.data && (
            <span className="sub">{agents.filter((a) => a.installed === "yes").length} of {agents.length} active</span>
          )}
          <span className="spacer" />
          <Button
            variant="secondary"
            size="sm"
            loading={testing}
            onClick={() => void handleTestCapture()}
          >
            Test capture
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
            Live capture received from <b>{lastCapture.agent}</b>: {lastCapture.title ?? lastCapture.prId}
          </NoticeBanner>
        )}

        {agentsQuery.loading && agents.length === 0 ? (
          <div className="disclosure">Checking installed agent hooks…</div>
        ) : (
          agents.map((agent) => {
            const meta = AGENT_META[agent.agent]
            const badge = statusBadge(agent.installed)
            const isBusy = busyAgent === agent.agent
            const isInstalled = agent.installed === "yes"
            const needsUpgrade = agent.installed === "legacy" || agent.installed === "outdated"

            return (
              <div key={agent.agent} className="settings-item-card" data-agent={agent.agent}>
                <div className="settings-item-card__head">
                  <div className="settings-item-card__info">
                    <div className="settings-item-card__title">
                      <span>{meta.label}</span>
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                      <Badge variant={agent.detected ? "blue" : "neutral"}>
                        {agent.detected ? "Detected" : "Not detected"}
                      </Badge>
                    </div>
                    <div className="settings-item-card__meta">
                      <span>Last event: {formatRelativeTime(agent.lastEventAt)}</span>
                      {agent.configPath && (
                        <>
                          <span>·</span>
                          <code>{agent.configPath}</code>
                        </>
                      )}
                    </div>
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
                        Upgrade hook
                      </Button>
                    ) : !isInstalled ? (
                      <Button
                        variant="primary"
                        size="sm"
                        loading={isBusy}
                        onClick={() => void handleInstall(agent.agent)}
                      >
                        Install hook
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
                <div className="mf-field-row__help">{meta.description}</div>
                {agent.installed === "legacy" && (
                  <div className="mf-field-row__help">
                    This is the hook of the old MeatFirewall plugin. Remove cannot delete the old hook; Upgrade hook replaces it,
                    after asking.
                  </div>
                )}
                {agent.error && (
                  <ErrorBanner message={agent.error} />
                )}
              </div>
            )
          })
        )}
      </div>

      <div className="block">
        <div className="block-head">
          <h3>Failed inbox items</h3>
          {visibleFailed && <span className="sub">{visibleFailed.length} failed</span>}
        </div>

        <div className="disclosure">
          <span>Failed capture events are quarantined in</span>
          <code>{failedDir}</code>
        </div>

        {!visibleFailed ? (
          <p className="mf-field-row__help">
            This screen cannot list the folder. Open it to check for events that could not be read.
          </p>
        ) : visibleFailed.length === 0 ? (
          <p className="mf-field-row__help">
            No failed capture events in the inbox. Malformed or unreadable hook payloads will appear here for inspection.
          </p>
        ) : (
          <ul className="settings-failed-list" aria-label="Failed inbox items">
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
        )}
      </div>

      <Modal
        open={replacing !== null}
        onClose={() => setReplacing(null)}
        title={replacing ? `Replace the old ${AGENT_META[replacing].label} hook?` : ""}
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
