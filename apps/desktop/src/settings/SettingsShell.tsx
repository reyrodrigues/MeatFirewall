import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { useQuery } from "../bridge/index.tsx"
import { cx, NoticeBanner } from "../components/index.ts"
import { AccountSettings } from "./AccountSettings.tsx"
import { AgentsSettings } from "./AgentsSettings.tsx"
import { DataPrivacySettings } from "./DataPrivacySettings.tsx"
import { GeneralSettings } from "./GeneralSettings.tsx"
import { ReviewSettings } from "./ReviewSettings.tsx"
import "./settings.css"
import type { SettingsSectionId, SettingsShellProps } from "./types.ts"

interface NavEntry {
  id: SettingsSectionId
  label: string
  icon: ReactNode
}

const NAV_ITEMS: ReadonlyArray<NavEntry> = [
  {
    id: "models",
    label: "Models",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M12 3 4 7v10l8 4 8-4V7l-8-4Z" />
        <path d="M12 12 4 7M12 12l8-5M12 12v9" />
      </svg>
    ),
  },
  {
    id: "review",
    label: "Review",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M4 6h16M4 12h16M4 18h10" />
        <circle cx="9" cy="6" r="1.8" fill="currentColor" />
        <circle cx="15" cy="12" r="1.8" fill="currentColor" />
        <circle cx="7" cy="18" r="1.8" fill="currentColor" />
      </svg>
    ),
  },
  {
    id: "agents",
    label: "Agents",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M14 4l6 6-9 9H5v-6Z" />
        <path d="M12 6l6 6" />
      </svg>
    ),
  },
  {
    id: "account",
    label: "GitHub & Account",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="6" cy="5" r="2" />
        <circle cx="6" cy="19" r="2" />
        <circle cx="18" cy="19" r="2" />
        <path d="M6 7v10M18 17V9a4 4 0 0 0-4-4h-3" />
      </svg>
    ),
  },
  {
    id: "privacy",
    label: "Data & Privacy",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <rect x="4" y="10" width="16" height="10" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
      </svg>
    ),
  },
  {
    id: "general",
    label: "General",
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
      </svg>
    ),
  },
]

export function SettingsShell({
  activeSection: controlledSection,
  defaultSection,
  onSectionChange,
  modelsSlot,
  failedInboxItems,
  cloudAccount,
  storage,
  hostActions,
  appVersion,
  onShortcutOpen,
  enableShortcut = true,
  className,
}: SettingsShellProps) {
  const helloQuery = useQuery("core.hello", {})
  const [uncontrolledSection, setUncontrolledSection] = useState<SettingsSectionId>(
    defaultSection ?? (modelsSlot ? "models" : "review"),
  )
  const activeSection = controlledSection ?? uncontrolledSection
  const navRefs = useRef<Partial<Record<SettingsSectionId, HTMLButtonElement | null>>>({})
  const onShortcutOpenRef = useRef(onShortcutOpen)
  onShortcutOpenRef.current = onShortcutOpen

  const selectSection = (id: SettingsSectionId) => {
    if (controlledSection === undefined) {
      setUncontrolledSection(id)
    }
    onSectionChange?.(id)
  }

  useEffect(() => {
    if (!enableShortcut) return
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ",") {
        e.preventDefault()
        if (onShortcutOpenRef.current) {
          onShortcutOpenRef.current()
        } else {
          navRefs.current[activeSection]?.focus()
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [enableShortcut, activeSection])

  const handleNavKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx = -1
    if (e.key === "ArrowDown") nextIdx = (idx + 1) % NAV_ITEMS.length
    else if (e.key === "ArrowUp") nextIdx = (idx - 1 + NAV_ITEMS.length) % NAV_ITEMS.length
    else if (e.key === "Home") nextIdx = 0
    else if (e.key === "End") nextIdx = NAV_ITEMS.length - 1

    if (nextIdx !== -1) {
      e.preventDefault()
      const next = NAV_ITEMS[nextIdx]!
      selectSection(next.id)
      navRefs.current[next.id]?.focus()
    }
  }

  const versionLabel = appVersion ?? helloQuery.data?.version ?? "1.0.0"

  const renderSection = () => {
    switch (activeSection) {
      case "models":
        return (
          modelsSlot ?? (
            <section className="settings-section" aria-label="Models settings">
              <div className="page-head">
                <h1>Models</h1>
                <p>Connect model providers and pick the default reviewer model.</p>
              </div>
              <NoticeBanner variant="info" title="Models panel slot">
                Mount the WP 3A Models settings component via the <code>modelsSlot</code> prop.
              </NoticeBanner>
            </section>
          )
        )
      case "review":
        return <ReviewSettings />
      case "agents":
        return <AgentsSettings failedInboxItems={failedInboxItems} hostActions={hostActions} />
      case "account":
        return <AccountSettings cloudAccount={cloudAccount} hostActions={hostActions} />
      case "privacy":
        return (
          <DataPrivacySettings
            storage={storage}
            cloudAccount={cloudAccount}
            hostActions={hostActions}
          />
        )
      case "general":
        return <GeneralSettings hostActions={hostActions} />
    }
  }

  return (
    <div className={cx("settings-shell", className)}>
      <div className="settings-layout">
        <nav className="mf-sidebar-nav" aria-label="Settings sections">
          <div className="mf-sidebar-nav__title">MeatFirewall</div>
          {NAV_ITEMS.map((item, idx) => {
            const active = item.id === activeSection
            return (
              <button
                key={item.id}
                ref={(el) => {
                  navRefs.current[item.id] = el
                }}
                type="button"
                aria-current={active ? "page" : undefined}
                className={cx("mf-sidebar-nav__item", active && "is-active")}
                onClick={() => selectSection(item.id)}
                onKeyDown={(e) => handleNavKeyDown(e, idx)}
              >
                {item.icon}
                <span style={{ flex: 1 }}>{item.label}</span>
              </button>
            )
          })}
          <div className="mf-sidebar-nav__footer">MeatFirewall {versionLabel} · macOS</div>
        </nav>

        <main className="settings-main" aria-live="polite">
          {renderSection()}
        </main>
      </div>
    </div>
  )
}
