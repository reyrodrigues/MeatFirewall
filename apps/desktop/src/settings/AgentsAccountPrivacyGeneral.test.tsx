import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import {
  AccountSettings,
  AgentsSettings,
  DataPrivacySettings,
  GeneralSettings,
  type FailedInboxItem,
  type StorageBreakdown,
} from "./index.ts"

afterEach(cleanup)

describe("AgentsSettings (WP 3B)", () => {
  test("displays agent statuses, installs/removes hooks, tests capture, and renders failed inbox items", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onRetryFailedInbox = vi.fn()
    const failedItems: FailedInboxItem[] = [
      {
        id: "fail-1",
        filename: "p.antigravity.1734800000.json",
        agent: "antigravity",
        reason: "Invalid JSON payload from hook",
      },
    ]

    render(
      <CoreProvider client={client}>
        <AgentsSettings
          failedInboxItems={failedItems}
          hostActions={{ onRetryFailedInbox }}
        />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("Claude Code")).toBeTruthy()
      expect(screen.getByText("OpenCode")).toBeTruthy()
      expect(screen.getByText("Antigravity")).toBeTruthy()
    })

    // Failed inbox item is displayed
    expect(screen.getByText("p.antigravity.1734800000.json")).toBeTruthy()
    expect(screen.getByText("Invalid JSON payload from hook")).toBeTruthy()

    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetryFailedInbox).toHaveBeenCalledWith("fail-1")

    // Install Antigravity hook (starts not installed in default mock)
    const agyCard = document.querySelector('[data-agent="antigravity"]') as HTMLElement
    expect(agyCard).toBeTruthy()
    await user.click(within(agyCard).getByRole("button", { name: "Install hook" }))

    await waitFor(async () => {
      const { agents } = await client.call("agents.status", {})
      expect(agents.find((a) => a.agent === "antigravity")?.installed).toBe("yes")
    })

    // Remove the OpenCode hook (a legacy one, like Claude Code's here, has no Remove)
    const opencodeCard = document.querySelector('[data-agent="opencode"]') as HTMLElement
    await user.click(within(opencodeCard).getByRole("button", { name: "Remove" }))

    await waitFor(async () => {
      const { agents } = await client.call("agents.status", {})
      expect(agents.find((a) => a.agent === "opencode")?.installed).toBe("no")
    })

    // Test capture triggers RPC and shows feedback
    await user.click(screen.getByRole("button", { name: "Test capture" }))
    await waitFor(() => {
      expect(screen.getByText(/hook script wrote a test event/i)).toBeTruthy()
    })
  })
})

describe("AccountSettings (WP 3B)", () => {
  test("shows gh status, signed-out state, privacy statement, and persists sync toggle", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <AccountSettings capabilities={{ cloudAccount: true, cloudSync: true }} hostActions={{ onSignIn: () => {} }} />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("Connected as @sam")).toBeTruthy()
      expect(screen.getByText("/opt/homebrew/bin/gh")).toBeTruthy()
      expect(screen.getByText("2.83.0")).toBeTruthy()
    })

    // Signed-out state & privacy statement
    expect(screen.getByText(/fully usable signed out/i)).toBeTruthy()
    expect(screen.getByText(/not end-to-end encrypted/i)).toBeTruthy()

    // Sync toggle starts off and persists when toggled
    const syncToggle = screen.getByRole("switch", { name: "Enable MeatFirewall Cloud sync" })
    expect(syncToggle.getAttribute("aria-checked")).toBe("false")
    await user.click(syncToggle)

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.cloud.enabled).toBe(true)
    })
  })

  test("shows gh auth login help when gh is signed out", async () => {
    const client = createMockCore({ latencyMs: 0, scenario: "error" })

    render(
      <CoreProvider client={client}>
        <AccountSettings />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("GitHub CLI needs attention")).toBeTruthy()
      expect(screen.getAllByText(/gh auth login/i).length).toBeGreaterThan(0)
    })
  })
})

describe("DataPrivacySettings (WP 3B)", () => {
  test("displays data folder, storage breakdown, clears caches, and enforces DELETE confirmation gate", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onClearCaches = vi.fn().mockResolvedValue({ freedBytes: 2_097_152 })
    const onDeleteCloudData = vi.fn().mockResolvedValue(undefined)
    const storage: StorageBreakdown = {
      totalBytes: 5_242_880,
      appDbBytes: 1_048_576,
      cacheBytes: 2_097_152,
      logsBytes: 524_288,
      legacyBytes: 1_572_864,
    }

    await client.call("settings.update", { patch: { cloud: { enabled: true } } })

    render(
      <CoreProvider client={client}>
        <DataPrivacySettings
          storage={storage}
          capabilities={{ clearCaches: true, cloudAccount: true, cloudSync: true }}
          hostActions={{ onClearCaches, onDeleteCloudData }}
        />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("Data home")).toBeTruthy()
      expect(screen.getByText("5.00 MB total")).toBeTruthy()
    })

    // Local vs synced vs never synced summary
    expect(screen.getByText("Stored locally")).toBeTruthy()
    expect(screen.getByText("Synced to Cloud (optional)")).toBeTruthy()
    expect(screen.getByText("Never synced")).toBeTruthy()
    expect(screen.getByText(/LLM API keys/)).toBeTruthy()

    // Clear caches
    await user.click(screen.getByRole("button", { name: "Clear caches" }))
    await waitFor(() => {
      expect(onClearCaches).toHaveBeenCalledTimes(1)
      expect(screen.getByText(/2.00 MB freed/)).toBeTruthy()
    })

    // Delete cloud data confirmation gate
    await user.click(screen.getByRole("button", { name: "Delete cloud data…" }))
    const confirmBtn = screen.getByRole("button", { name: "Delete permanently" }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    const confirmInput = screen.getByLabelText("Type DELETE to confirm cloud deletion")
    await user.type(confirmInput, "WRONG")
    expect(confirmBtn.disabled).toBe(true)

    await user.clear(confirmInput)
    await user.type(confirmInput, "DELETE")
    await waitFor(() => expect(confirmBtn.disabled).toBe(false))

    await user.click(confirmBtn)
    await waitFor(async () => {
      expect(onDeleteCloudData).toHaveBeenCalledTimes(1)
      const { settings } = await client.call("settings.get", {})
      expect(settings.cloud.enabled).toBe(false)
    })
  })
})

describe("GeneralSettings (WP 3B)", () => {
  test("displays external tools, saves path overrides, and confirms reset onboarding", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onOpenLogs = vi.fn()
    const onResetOnboarding = vi.fn()

    render(
      <CoreProvider client={client}>
        <GeneralSettings capabilities={{ launchAtLogin: true }} hostActions={{ onOpenLogs, onResetOnboarding }} />
      </CoreProvider>,
    )

    // Wait for tools and settings
    await waitFor(() => {
      expect(screen.getByText("/opt/homebrew/bin/gh")).toBeTruthy()
      expect(screen.getByText("2.83.0")).toBeTruthy()
      expect(screen.getByText("/usr/bin/git")).toBeTruthy()
      expect(screen.getByText("2.51.0")).toBeTruthy()
    })

    // Toggle launch at login
    const loginToggle = screen.getByRole("switch", { name: "Launch at login" })
    await user.click(loginToggle)
    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.general.launchAtLogin).toBe(true)
    })

    // Save tool path override for gh
    const ghCard = document.querySelector('[data-tool="gh"]') as HTMLElement
    const ghInput = within(ghCard).getByLabelText("Override path for gh")
    await user.type(ghInput, "/usr/local/bin/gh")
    await user.click(within(ghCard).getByRole("button", { name: "Save" }))

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.toolPaths.gh).toBe("/usr/local/bin/gh")
    })

    // Open logs action
    await user.click(screen.getByRole("button", { name: "Open logs" }))
    expect(onOpenLogs).toHaveBeenCalledTimes(1)

    // Reset onboarding with confirmation modal
    await user.click(screen.getByRole("button", { name: "Reset onboarding…" }))
    expect(screen.getByRole("dialog")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Confirm reset" }))

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.onboarded).toBe(false)
      expect(onResetOnboarding).toHaveBeenCalledTimes(1)
    })
  })
})
