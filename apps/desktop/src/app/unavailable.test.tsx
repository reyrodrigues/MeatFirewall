/** The hidden controls are matched by label, so a rename in src/settings must fail here. */
import { cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import SettingsScreen from "./SettingsScreen.tsx"
import { HIDDEN, UNAVAILABLE } from "./unavailable.ts"

afterEach(cleanup)

describe("settings that nothing carries out", () => {
  for (const [section, entry] of Object.entries(UNAVAILABLE)) {
    it(`hides every listed control under ${section}`, async () => {
      const view = render(
        <CoreProvider client={createMockCore({ latencyMs: 0 })}>
          <SettingsScreen section={section} onSection={() => {}} onClose={() => {}} onResetOnboarding={() => {}} />
        </CoreProvider>,
      )
      expect(view.container.textContent).toContain(entry.sentence)
      await waitFor(() => {
        for (const { selector, text } of entry.rules) {
          const found = [...view.container.querySelectorAll(`.settings-main ${selector}`)].filter((el) => !text || el.textContent?.includes(text))
          expect(found.length, `${selector} ${text}`).toBeGreaterThan(0)
          for (const el of found) expect(el.closest(`[${HIDDEN}]`), `${selector} ${text}`).not.toBeNull()
        }
      })
    })
  }

  it("leaves no button offering one of them", async () => {
    for (const section of Object.keys(UNAVAILABLE)) {
      const view = render(
        <CoreProvider client={createMockCore({ latencyMs: 0 })}>
          <SettingsScreen section={section} onSection={() => {}} onClose={() => {}} onResetOnboarding={() => {}} />
        </CoreProvider>,
      )
      await waitFor(() => expect(view.container.querySelector(".settings-main .block")).not.toBeNull())
      const offered = [...view.container.querySelectorAll(".settings-main button, .settings-main [role=switch]")]
        .filter((b) => !b.closest(`[${HIDDEN}]`))
        .map((b) => `${b.getAttribute("aria-label") ?? b.textContent}`)
      expect(offered.join("|")).not.toMatch(/sign in|sign out|sync|export|import|delete cloud|clear caches|check now|automatic updates|launch at login|menu bar|notif/i)
      cleanup()
    }
  })
})
