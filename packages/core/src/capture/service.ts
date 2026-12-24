/** The capture service the RPC layer calls: agent hooks and the test capture. */
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync } from "node:fs"
import { AppError, type Output } from "@meatfirewall/shared"
import type { CaptureService } from "../server/services.ts"
import { createInbox, type Inbox, type InboxDeps } from "./inbox.ts"
import * as installers from "./installers.ts"

type AgentStatus = Output<"agents.status">["agents"][number]
type Agent = installers.CaptureAgent

export interface CaptureDeps extends InboxDeps {
  /** Share the running inbox; without one the service makes its own for test captures. */
  inbox?: Inbox
  platform?: NodeJS.Platform
}

const NOT_ON_WINDOWS = "Agents cannot report pull requests on Windows yet. Add them by their address."

function runHook(script: string, input: string, ctx: installers.InstallContext): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", [script, "claude-code"], {
      env: { PATH: "/usr/bin:/bin", HOME: ctx.userHome, MEATFIREWALL_HOME: ctx.home },
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 10_000,
    })
    child.on("error", () => resolve(false))
    child.on("close", (exit) => resolve(exit === 0))
    child.stdin.on("error", () => {})
    child.stdin.end(input)
  })
}

export function createCaptureService(deps: CaptureDeps): CaptureService {
  const ctx: installers.InstallContext = { home: deps.home, userHome: deps.userHome }
  const inbox = deps.inbox ?? createInbox(deps)

  const lastEventAt = (agent: Agent): number | null => {
    if (deps.store.latestSessionByAgent) return deps.store.latestSessionByAgent(agent)
    const times = deps.store
      .listSessions({ since: 0 })
      .filter((s) => s.agent === agent && !s.discovered)
      .map((s) => s.recordedAt)
    return times.length ? Math.max(...times) : null
  }

  const failedCount = (agent: Agent): number => {
    try {
      return readdirSync(inbox.failedDir).filter((n) => n.split(".")[1] === agent).length
    } catch {
      return 0
    }
  }

  // The hook is a shell script, which Windows does not run by itself.
  const windows = (deps.platform ?? process.platform) === "win32"
  const needsHook = () => {
    if (windows) throw new AppError("internal", NOT_ON_WINDOWS)
  }

  const describe = (s: installers.InstallStatus): AgentStatus => {
    if (windows) return { ...s, lastEventAt: null, error: NOT_ON_WINDOWS }
    const failed = failedCount(s.agent)
    const problem = failed ? `${failed} capture event(s) could not be read; see ${inbox.failedDir}` : null
    return { ...s, lastEventAt: lastEventAt(s.agent), error: s.error ?? problem }
  }

  return {
    status: async () => installers.CAPTURE_AGENTS.map((agent) => describe(installers.status(agent, ctx))),
    install: async (agent) => {
      needsHook()
      return describe(installers.install(agent, ctx))
    },
    uninstall: async (agent) => describe(installers.uninstall(agent, ctx)),

    /** Runs the real hook script with a marked event and waits for the inbox to see it. Stores nothing. */
    async testCapture() {
      needsHook()
      const nonce = randomUUID()
      const script = installers.writeHookScript(deps.home)
      mkdirSync(inbox.dir, { recursive: true, mode: 0o700 })
      const payload = JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: `mf-test-${nonce}`,
        cwd: deps.home,
        tool_name: "Bash",
        tool_input: { command: "gh pr create --fill" },
        mf_test: nonce,
      })
      if (!(await runHook(script, payload, ctx))) throw new AppError("internal", "The capture hook script did not run")
      for (let attempt = 0; attempt < 50; attempt++) {
        await inbox.drain()
        if (inbox.acknowledged(nonce)) return { received: true }
        await new Promise((r) => setTimeout(r, 100))
      }
      return { received: false }
    },
  }
}

/**
 * What the core runs at startup: upgrade out-of-date installs of ours, drain and watch the
 * inbox, and hand back the service for the RPC layer. Upgrade failures are only logged.
 */
export async function startCapture(deps: CaptureDeps): Promise<{ service: CaptureService; inbox: Inbox; stop(): Promise<void> }> {
  const inbox = deps.inbox ?? createInbox(deps)
  const service = createCaptureService({ ...deps, inbox })
  for (const agent of installers.CAPTURE_AGENTS) {
    try {
      installers.upgrade(agent, { home: deps.home, userHome: deps.userHome })
    } catch (err) {
      deps.logger.warn("capture: could not upgrade hooks", { agent, error: err instanceof Error ? err.message : String(err) })
    }
  }
  // Not awaited: a full inbox asks GitHub about each event, and the core has to answer the app now.
  // `stop` cancels what is running and waits for it.
  void inbox.start()
  return { service, inbox, stop: () => inbox.stop() }
}
