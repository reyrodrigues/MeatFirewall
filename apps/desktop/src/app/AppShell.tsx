/** Core status, first run and the settings route around the review window. */
import type { Settings } from "@meatfirewall/shared"
import { Suspense, useEffect, useEffectEvent, useRef, useState } from "react"
import { useCore, useCoreStatus, useEvent, useQuery } from "../bridge/index.tsx"
import { isSupervised } from "../bridge/status.ts"
import { CoreStoppedState } from "../review/files/States.tsx"
import { ReviewWindow } from "./ReviewWindow.tsx"
import type { OnboardingStep } from "../onboarding/index.ts"
import { useSettingsRoute } from "./route.ts"
import { createUpdateSource, useUpdates } from "./updates.ts"
import { OnboardingScreen, SettingsScreen } from "./screens.ts"
import "../review/files/files.css"
import "./app.css"

export function AppShell() {
  const client = useCore()
  const supervisor = isSupervised(client) ? client : null
  const status = useCoreStatus()
  const { route, open, close } = useSettingsRoute()
  const settingsQuery = useQuery("settings.get", {})
  const settings = settingsQuery.data?.settings
  const [updateSource] = useState(createUpdateSource)
  const updates = useUpdates(updateSource, settings?.general.autoUpdate)
  const [setup, setSetup] = useState<OnboardingStep | null>(null)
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

  const closeSetup = () => {
    setSetup(null)
    void settingsQuery.refetch()
  }
  const escapeSetup = useEffectEvent(closeSetup)
  // The keyboard goes into the setup, and back to the button that opened it.
  const setupScreen = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (setup === null) return
    const from = document.activeElement as HTMLElement | null
    setupScreen.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".mf-modal-backdrop")) escapeSetup()
    }
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("keydown", onKey)
      from?.focus()
    }
  }, [setup])

  const failed = status.state === "failed" || status.state === "stopped"

  const everRan = useRef(false)
  if (status.state === "running") everRan.current = true
  const reconnecting = status.state === "restarting" || (status.state === "starting" && everRan.current)

  /** Newer than `settings` until they are fetched again, so two quick changes keep each other. */
  const voice = useRef(settings?.voice)
  useEffect(() => {
    voice.current = settings?.voice
  }, [settings])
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
        onSetup={setSetup}
        covered={Boolean(route) || setup !== null || failed}
        settled={Boolean(settings || settingsQuery.error)}
        onIntroduced={() =>
          void client
            .call("settings.update", { patch: { introduced: true } })
            .then(() => settingsQuery.refetch())
            .catch(() => {})
        }
        reconnecting={reconnecting}
        updates={updates}
      />

      {/* These stay mounted while the core is down, so nothing typed in them is lost. */}
      {setup !== null && (
        <div className="app-screen" role="dialog" tabIndex={-1} aria-modal="true" aria-label="Setup" ref={setupScreen}>
          <Suspense fallback={<div className="app-screen__card">Loading…</div>}>
            <OnboardingScreen step={setup} onDone={closeSetup} onClose={closeSetup} />
          </Suspense>
        </div>
      )}
      {route && (
        <div className="app-screen app-screen--settings" role="dialog" aria-modal="true" aria-label="Settings" ref={overlay}>
          <Suspense fallback={<div className="app-screen__card">Loading…</div>}>
            <SettingsScreen
              section={route.section}
              updates={updates}
              onSection={open}
              onClose={close}
              onResetOnboarding={() => {
                close()
                setSetup(1)
              }}
            />
          </Suspense>
        </div>
      )}
      {failed && (
        <div className="app-screen app-screen--top" data-testid="core-failed">
          <div className="app-screen__card">
            <CoreStoppedState
              message={status.error?.message}
              onRestart={() => void supervisor?.restartCore()}
              onOpenLogs={() => void supervisor?.openLogs()}
            />
          </div>
        </div>
      )}
    </>
  )
}
