/**
 * Settings controls that nothing carries out yet: no command exists for them in the core or the
 * shell. They are hidden, so that nothing can look as if it worked, and a sentence says so.
 * Matched by their visible labels in src/settings; unavailable.test.tsx fails if one is renamed.
 */
import { useLayoutEffect, type RefObject } from "react"
import type { SettingsSectionId } from "../settings/index.ts"

export interface Rule {
  selector: string
  /** Text the element must contain. */
  text?: string
}

export const UNAVAILABLE: Partial<Record<SettingsSectionId, { sentence: string; rules: Rule[] }>> = {
  review: {
    sentence: "Notifications are not available in this version.",
    rules: [{ selector: ".block", text: "Notifications" }],
  },
  account: {
    sentence: "Cloud accounts and sync are not available in this version. Nothing is sent to a MeatFirewall service.",
    rules: [{ selector: ".block", text: "MeatFirewall Cloud" }],
  },
  privacy: {
    sentence: "Cloud sync, clearing caches, export, import and deleting cloud data are not available in this version.",
    rules: [
      { selector: ".mf-field-row", text: "Clear local caches" },
      { selector: ".mf-field-row", text: "Export & import review data" },
      { selector: ".settings-danger-block" },
      { selector: "p", text: "Storage size breakdown will populate" },
      { selector: ".settings-storage-col", text: "Synced to Cloud" },
    ],
  },
  general: {
    sentence: "Launch at login, the menu bar icon and automatic updates are not available in this version.",
    rules: [
      { selector: ".mf-field-row", text: "Launch at login" },
      { selector: ".mf-field-row", text: "Show menu bar icon" },
      { selector: ".mf-field-row", text: "Automatic updates" },
    ],
  },
}

export const HIDDEN = "data-app-unavailable"

export function useHideUnavailable(root: RefObject<HTMLElement | null>, section: SettingsSectionId): void {
  useLayoutEffect(() => {
    const node = root.current
    const rules = UNAVAILABLE[section]?.rules
    if (!node || !rules) return
    const hide = () => {
      for (const { selector, text } of rules) {
        for (const el of node.querySelectorAll(`.settings-main ${selector}`)) {
          if (!text || el.textContent?.includes(text)) el.setAttribute(HIDDEN, "")
        }
      }
    }
    hide()
    const observer = new MutationObserver(hide)
    observer.observe(node, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      for (const el of node.querySelectorAll(`[${HIDDEN}]`)) el.removeAttribute(HIDDEN)
    }
  }, [root, section])
}
