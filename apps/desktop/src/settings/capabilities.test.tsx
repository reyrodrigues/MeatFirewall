import { cleanup, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { SettingsShell } from "./SettingsShell.tsx"
import { createTestCore, renderWith } from "./testSupport.tsx"

const openLogs = vi.hoisted(() => vi.fn(async () => {}))
vi.mock("../bridge/index.tsx", async (actual) => ({ ...(await actual<object>()), openLogs }))

afterEach(cleanup)

const developerWords = /wire|hostActions|modelsSlot|RPC|contract|WP 3|host shell|MEATFIREWALL_HOME|DELETE \/v1/i

describe("11. controls that do nothing", () => {
  test("none is shown by default, and no sentence is written for developers", async () => {
    const user = userEvent.setup()
    renderWith(createTestCore().client, <SettingsShell />)
    for (const section of ["Models", "Review", "Agents", "GitHub & GitLab", "Data & Privacy", "General"]) {
      await user.click(screen.getByRole("button", { name: section }))
      await screen.findByRole("heading", { level: 1, name: section })
      await new Promise((r) => setTimeout(r, 10))
      expect(document.body.textContent).not.toMatch(developerWords)
      for (const name of [
        /Launch at login/,
        /menu bar/i,
        /Automatic updates/,
        /Notify when/,
        /cloud/i,
        /Export/,
        /^Import…/,
        /Check now/,
        /Sign in/,
      ]) {
        expect(screen.queryByRole("switch", { name })).toBeNull()
        expect(screen.queryByRole("button", { name })).toBeNull()
      }
    }
  })

  test("appear when the integrator says they are available", async () => {
    const user = userEvent.setup()
    renderWith(
      createTestCore().client,
      <SettingsShell defaultSection="general" capabilities={{ launchAtLogin: true, menuBar: true, autoUpdate: true }} />,
    )
    expect(await screen.findByRole("switch", { name: "Launch at login" })).toBeTruthy()
    expect(screen.getByRole("switch", { name: "Show menu bar icon" })).toBeTruthy()
    expect(screen.getByRole("switch", { name: "Automatic updates" })).toBeTruthy()
    // "Check now" needs someone to do the checking.
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Open logs" }))
    expect(openLogs).toHaveBeenCalledTimes(1)
  })
})
