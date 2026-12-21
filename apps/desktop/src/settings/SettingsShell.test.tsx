import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { ReviewSettings, SettingsShell } from "./index.ts"

afterEach(cleanup)

describe("SettingsShell (WP 3B)", () => {
  test("navigates across all six sections via click and keyboard and renders modelsSlot", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <SettingsShell
          defaultSection="models"
          modelsSlot={<div data-testid="wp3a-models">WP 3A Models Panel</div>}
        />
      </CoreProvider>,
    )

    expect(screen.getByTestId("wp3a-models")).toBeTruthy()

    const nav = screen.getByRole("navigation", { name: "Settings sections" })
    expect(nav).toBeTruthy()

    // Click through all sections
    await user.click(screen.getByRole("button", { name: "Review" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Review" })).toBeTruthy())

    await user.click(screen.getByRole("button", { name: "Agents" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Agents" })).toBeTruthy())

    await user.click(screen.getByRole("button", { name: "GitHub & Account" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "GitHub & Account" })).toBeTruthy())

    await user.click(screen.getByRole("button", { name: "Data & Privacy" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "Data & Privacy" })).toBeTruthy())

    await user.click(screen.getByRole("button", { name: "General" }))
    await waitFor(() => expect(screen.getByRole("heading", { name: "General" })).toBeTruthy())

    // Keyboard navigation: Home -> Models, ArrowDown -> Review
    const generalBtn = screen.getByRole("button", { name: "General" })
    generalBtn.focus()
    fireEvent.keyDown(generalBtn, { key: "Home" })
    expect(screen.getByTestId("wp3a-models")).toBeTruthy()

    const modelsBtn = screen.getByRole("button", { name: "Models" })
    fireEvent.keyDown(modelsBtn, { key: "ArrowDown" })
    await waitFor(() => expect(screen.getByRole("heading", { name: "Review" })).toBeTruthy())
  })

  test("handles ⌘, keyboard shortcut when enabled", () => {
    const client = createMockCore({ latencyMs: 0 })
    const onShortcutOpen = vi.fn()

    render(
      <CoreProvider client={client}>
        <SettingsShell onShortcutOpen={onShortcutOpen} />
      </CoreProvider>,
    )

    fireEvent.keyDown(window, { key: ",", metaKey: true })
    expect(onShortcutOpen).toHaveBeenCalledTimes(1)
  })
})

describe("ReviewSettings (WP 3B)", () => {
  test("saves autopilot timing, extra low-touch glob patterns, and notification toggles", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <ReviewSettings capabilities={{ captureNotifications: true, briefNotifications: true }} />
      </CoreProvider>,
    )

    // Wait for settings to load
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Increase Base time per file" })).toBeTruthy()
    })

    // Adjust autopilot base time (default 30s -> 35s)
    await user.click(screen.getByRole("button", { name: "Increase Base time per file" }))
    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.autopilot.baseSeconds).toBe(35)
    })

    // Add a low-touch pattern using TextField
    const patternInput = screen.getByLabelText("Add low-touch glob pattern")
    await user.type(patternInput, "**/*.generated.ts")
    await user.click(screen.getByRole("button", { name: "Add pattern" }))

    await waitFor(() => {
      expect(screen.getByText("**/*.generated.ts")).toBeTruthy()
    })
    let current = (await client.call("settings.get", {})).settings
    expect(current.lowTouchPatterns).toEqual(["**/*.generated.ts"])

    // Remove the pattern
    await user.click(screen.getByRole("button", { name: "Remove pattern **/*.generated.ts" }))
    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.lowTouchPatterns).toEqual([])
    })

    // Toggle notifications
    const briefsToggle = screen.getByRole("switch", { name: "Notify when pre-review briefs finish" })
    expect(briefsToggle.getAttribute("aria-checked")).toBe("false")
    await user.click(briefsToggle)

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.notifications.briefsDone).toBe(true)
    })

    // Reset autopilot timing defaults
    await user.click(screen.getByRole("button", { name: "Reset defaults" }))
    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.autopilot.baseSeconds).toBe(30)
    })
  })

  test("preserves rapid consecutive stepper clicks with optimistic updates", async () => {
    const client = createMockCore({ latencyMs: 30 })

    render(
      <CoreProvider client={client}>
        <ReviewSettings capabilities={{ captureNotifications: true, briefNotifications: true }} />
      </CoreProvider>,
    )

    const incBtn = await screen.findByRole("button", { name: "Increase Base time per file" })
    fireEvent.click(incBtn)
    fireEvent.click(incBtn)

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.autopilot.baseSeconds).toBe(40)
    })
  })
})
