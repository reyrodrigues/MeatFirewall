import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { createMenuCommandRegistry, MENU_COMMANDS, MenuTray } from "./index.ts"

afterEach(cleanup)

describe("MenuTray (WP 3B)", () => {
  test("displays active PR count, core status, capture badge, and dispatches commands", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onOpenReview = vi.fn()
    const onAddPr = vi.fn()
    const onOpenSettings = vi.fn()
    const onQuit = vi.fn()

    render(
      <CoreProvider client={client}>
        <MenuTray
          handlers={{
            "open-review": onOpenReview,
            "add-pr": onAddPr,
            "open-settings": onOpenSettings,
            quit: onQuit,
          }}
        />
      </CoreProvider>,
    )

    // Trigger button shows active PR count (2 PRs in default mock)
    const trigger = screen.getByRole("button", { name: "MeatFirewall menu" })
    await waitFor(() => {
      expect(trigger.textContent).toContain("2")
    })

    // Fire a capture event -> badge updates to +1
    await act(async () => {
      await client.call("agents.testCapture", {})
    })
    await waitFor(() => {
      expect(trigger.textContent).toContain("+1")
    })

    // Open popover
    await user.click(trigger)
    expect(screen.getByRole("menu", { name: "MeatFirewall menu" })).toBeTruthy()
    expect(screen.getByText("Core running")).toBeTruthy()
    expect(screen.getByText("2 PRs")).toBeTruthy()
    expect(screen.getByText("+1 new")).toBeTruthy()

    // Click Settings command
    await user.click(screen.getByRole("menuitem", { name: /Settings/ }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    // Reopen and click Open review -> clears capture badge and dispatches
    await user.click(trigger)
    await user.click(screen.getByRole("menuitem", { name: /Open review/ }))
    expect(onOpenReview).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(trigger.textContent).not.toContain("+1")
    })

    // Reopen and click Add PR & Quit
    await user.click(trigger)
    await user.click(screen.getByRole("menuitem", { name: /Add PR/ }))
    expect(onAddPr).toHaveBeenCalledTimes(1)

    await user.click(trigger)
    await user.click(screen.getByRole("menuitem", { name: /Quit MeatFirewall/ }))
    expect(onQuit).toHaveBeenCalledTimes(1)
  })

  test("does not duplicate window-level ⌘N listener from WP 2A", () => {
    const client = createMockCore({ latencyMs: 0 })
    const onAddPr = vi.fn()

    render(
      <CoreProvider client={client}>
        <MenuTray handlers={{ "add-pr": onAddPr }} embedded />
      </CoreProvider>,
    )

    fireEvent.keyDown(window, { key: "n", metaKey: true })
    expect(onAddPr).not.toHaveBeenCalled()
  })

  test("createMenuCommandRegistry dispatches registered commands and reports availability", () => {
    const fn = vi.fn()
    const reg = createMenuCommandRegistry({ "open-settings": fn })

    expect(reg.commands).toBe(MENU_COMMANDS)
    expect(reg.isAvailable("open-settings")).toBe(true)
    expect(reg.isAvailable("quit")).toBe(false)
    expect(reg.dispatch("open-settings")).toBe(true)
    expect(reg.dispatch("quit")).toBe(false)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
