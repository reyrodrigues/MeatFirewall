/** Window chrome, core status, first run and the settings route around the review window. */
import type { ModelRef } from "@meatfirewall/shared"
import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import { CoreProvider, useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { CoreStoppedState } from "../review/files/States.tsx"
import { createRelayClient, type RelayClient } from "./client.ts"
import { openLogs, restartCore, useCoreStatus } from "./coreStatus.ts"
import { ReviewWindow } from "./ReviewWindow.tsx"
import { useSettingsRoute } from "./route.ts"
import { OnboardingScreen, SettingsScreen } from "./screens.ts"
import "../review/files/files.css"
import "./app.css"

export function AppShell() {
  const base = useCore()
  const client = useMemo(() => createRelayClient(base), [base])
  return (
    <CoreProvider client={client}>
      <Shell client={client} />
    </CoreProvider>
  )
}

function Shell({ client }: { client: RelayClient }) {
  const status = useCoreStatus()
  const { route, open, close } = useSettingsRoute()
  const settingsQuery = useQuery("settings.get", {})
  const settings = settingsQuery.data?.settings
  const [skipped, setSkipped] = useState(false)
  useEvent("models.changed", () => void settingsQuery.refetch())

  // Settings may have changed anything; ask again when the screen closes.
  const wasOpen = useRef(false)
  const opener = useRef<HTMLElement | null>(null)
  if (route && !wasOpen.current) opener.current = document.activeElement as HTMLElement | null
  useEffect(() => {
    if (wasOpen.current && !route) {
      void settingsQuery.refetch()
      opener.current?.focus()
    }
    wasOpen.current = Boolean(route)
  }, [route, settingsQuery])

  const model: ModelRef | null = settings?.reviewerModel ?? null
  const firstRun = Boolean(settings && !settings.onboarded && !model && !skipped)
  const failed = status.state === "failed" || status.state === "stopped"

  const everRan = useRef(false)
  const reconnecting = status.state === "restarting" || (status.state === "starting" && everRan.current)

  // After a restart, have every pane ask again. Nothing is remounted.
  const [recovered, setRecovered] = useState(0)
  const down = useRef(false)
  useEffect(() => {
    if (status.state !== "running") {
      if (status.state !== "starting" || everRan.current) down.current = true
      return
    }
    everRan.current = true
    if (!down.current) return
    down.current = false
    client.emitLocal("prs.changed", {})
    void settingsQuery.refetch()
    setRecovered((n) => n + 1)
  }, [status.state, client, settingsQuery])

  return (
    <>
      <ReviewWindow
        settings={settings}
        onOpenSettings={(section) => open(section)}
        covered={Boolean(route) || firstRun || failed}
        reconnecting={reconnecting}
        recovered={recovered}
        emitUpdated={(prId) => client.emitLocal("pr.updated", { prId })}
      />

      {failed && (
        <div className="app-screen" data-testid="core-failed">
          <div className="app-screen__card">
            <CoreStoppedState message={status.error} onRestart={() => void restartCore()} onOpenLogs={() => void openLogs()} />
          </div>
        </div>
      )}
      {!failed && route && (
        <div className="app-screen" role="dialog" aria-modal="true" aria-label="Settings" onKeyDown={(e) => e.key === "Escape" && close()}>
          <Suspense fallback={<div className="app-screen__card">Loading…</div>}>
            <SettingsScreen section={route.section} model={model} onClose={close} />
          </Suspense>
        </div>
      )}
      {!failed && !route && firstRun && (
        <div className="app-screen" role="dialog" aria-modal="true" aria-label="First run">
          <Suspense fallback={<div className="app-screen__card">Loading…</div>}>
            <OnboardingScreen onOpenModels={() => open("models")} onSkip={() => setSkipped(true)} />
          </Suspense>
        </div>
      )}
    </>
  )
}
