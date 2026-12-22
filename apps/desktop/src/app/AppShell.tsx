/** Core status, first run and the settings route around the review window. */
import type { Settings } from "@meatfirewall/shared"
import { Suspense, useEffect, useRef, useState } from "react"
import { useCore, useCoreStatus, useEvent, useQuery } from "../bridge/index.tsx"
import { isSupervised } from "../bridge/status.ts"
import { CoreStoppedState } from "../review/files/States.tsx"
import { ReviewWindow } from "./ReviewWindow.tsx"
import { useSettingsRoute } from "./route.ts"
import { OnboardingScreen, SettingsScreen } from "./screens.ts"
import "../review/files/files.css"
import "./app.css"

export function AppShell() {
  const client = useCore()
  // Called on this client, not through the bridge's plain functions: those act on whichever
  // CoreProvider rendered last, which here may be the diff pane's.
  const supervisor = isSupervised(client) ? client : null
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

  // On the window: WebKit does not focus a clicked button, so focus is often on the body.
  const overlay = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!route) return
    const onKey = (e: KeyboardEvent) => {
      // A settings dialog is portalled elsewhere: its Escape must only close that.
      const inside = e.target === document.body || overlay.current?.contains(e.target as Node)
      if (e.key === "Escape" && !e.defaultPrevented && inside && !document.querySelector(".mf-modal-backdrop")) close()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [route, close])

  // Not "no model": step 2 of the flow saves one while step 3 is still to come.
  const firstRun = Boolean(settings && !settings.onboarded && !skipped)
  const failed = status.state === "failed" || status.state === "stopped"

  const everRan = useRef(false)
  if (status.state === "running") everRan.current = true
  const reconnecting = status.state === "restarting" || (status.state === "starting" && everRan.current)

  /** Newer than `settings` until they are fetched again, so two quick changes keep each other. */
  const voice = useRef(settings?.voice)
  useEffect(() => { voice.current = settings?.voice }, [settings])
  const changeVoice = (patch: Partial<Settings["voice"]>) => {
    if (!voice.current) return
    // An update replaces the whole group, so the other value goes along.
    voice.current = { ...voice.current, ...patch }
    void chooseModel({ voice: voice.current })
  }

  const chooseModel = async (patch: Record<string, unknown>) => {
    await client.call("settings.update", { patch })
    await settingsQuery.refetch()
  }

  return (
    <>
      <ReviewWindow
        settings={settings}
        onOpenSettings={(section) => open(section)}
        onVoice={changeVoice}
        onChooseModel={(reviewerModel) => void chooseModel({ reviewerModel })}
        covered={Boolean(route) || firstRun || failed}
        reconnecting={reconnecting}
      />

      {/* These stay mounted while the core is down, so nothing typed in them is lost. */}
      {firstRun && (
        <div className="app-screen" role="dialog" aria-modal="true" aria-label="First run">
          <Suspense fallback={<div className="app-screen__card">Loading…</div>}>
            <OnboardingScreen onDone={() => void settingsQuery.refetch()} onSkip={() => setSkipped(true)} />
          </Suspense>
        </div>
      )}
      {route && (
        <div
          className="app-screen app-screen--settings"
          role="dialog"
          aria-modal="true"
          aria-label="Settings"
          ref={overlay}
        >
          <Suspense fallback={<div className="app-screen__card">Loading…</div>}>
            <SettingsScreen
              section={route.section}
              onSection={open}
              onClose={close}
              onResetOnboarding={() => {
                setSkipped(false)
                close()
              }}
            />
          </Suspense>
        </div>
      )}
      {failed && (
        <div className="app-screen app-screen--top" data-testid="core-failed">
          <div className="app-screen__card">
            <CoreStoppedState message={status.error?.message} onRestart={() => void supervisor?.restartCore()} onOpenLogs={() => void supervisor?.openLogs()} />
          </div>
        </div>
      )}
    </>
  )
}
