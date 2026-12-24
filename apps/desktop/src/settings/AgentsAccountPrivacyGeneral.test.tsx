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
        <AgentsSettings failedInboxItems={failedItems} hostActions={{ onRetryFailedInbox }} />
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
    await user.click(within(agyCard).getByRole("button", { name: "Install" }))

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
    await user.click(screen.getByRole("button", { name: "Test the hook script" }))
    await waitFor(() => {
      expect(screen.getByText(/hook script wrote a test event/i)).toBeTruthy()
    })
  })
})

describe("AccountSettings (WP 3B)", () => {
  test("shows both hosts, and one check for the two", async () => {
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <AccountSettings />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getAllByText("Signed in as @sam")).toHaveLength(2)
      expect(screen.getByText("/opt/homebrew/bin/glab")).toBeTruthy()
      expect(screen.getByText("/opt/homebrew/bin/gh")).toBeTruthy()
      expect(screen.getByText("2.83.0")).toBeTruthy()
    })

    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Check again"])
    expect(screen.queryByRole("switch")).toBeNull()
  })

  test("with one host connected, the other is an offer and not a problem", async () => {
    const client = createMockCore({ latencyMs: 0 })
    const real = client.call.bind(client)
    client.call = (async (method: string, input: unknown) => {
      const answer = await real(method as "tools.status", input as object)
      if (method !== "tools.status") return answer
      return {
        ...answer,
        tools: answer.tools.map((t) => (t.name === "gh" ? { ...t, path: null, version: null, ok: false, detail: "Not found" } : t)),
        ghLogin: null,
        gitlabLogins: [{ host: "git.corp.example", login: "sam" }],
      }
    }) as typeof client.call
    render(
      <CoreProvider client={client}>
        <AccountSettings />
      </CoreProvider>,
    )
    expect(await screen.findByText("Signed in as @sam on git.corp.example")).toBeTruthy()
    expect(screen.getByText("Use GitHub too")).toBeTruthy()
    expect(screen.queryByText(/CLI not found/)).toBeNull()
  })

  test("shows gh auth login help when gh is signed out", async () => {
    const client = createMockCore({ latencyMs: 0, scenario: "error" })

    render(
      <CoreProvider client={client}>
        <AccountSettings />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("Sign in to GitHub")).toBeTruthy()
      expect(screen.getAllByText(/gh auth login/i).length).toBeGreaterThan(0)
    })
  })
})

describe("DataPrivacySettings (WP 3B)", () => {
  test("displays data folder, storage breakdown, and clears caches", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onClearCaches = vi.fn().mockResolvedValue({ freedBytes: 2_097_152 })
    const storage: StorageBreakdown = {
      totalBytes: 5_242_880,
      appDbBytes: 1_048_576,
      cacheBytes: 2_097_152,
      logsBytes: 524_288,
      legacyBytes: 1_572_864,
    }

    render(
      <CoreProvider client={client}>
        <DataPrivacySettings storage={storage} hostActions={{ onClearCaches }} />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("Data folder")).toBeTruthy()
      expect(screen.getByText("5.00 MB total")).toBeTruthy()
    })

    // Clear caches
    await user.click(screen.getByRole("button", { name: "Clear caches" }))
    await waitFor(() => {
      expect(onClearCaches).toHaveBeenCalledTimes(1)
      expect(screen.getByText(/2.00 MB freed/)).toBeTruthy()
    })
  })
})

describe("GeneralSettings (WP 3B)", () => {
  test("displays external tools, saves path overrides, and runs the setup again", async () => {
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
    const ghInput = within(ghCard).getByLabelText("Path of gh")
    await user.type(ghInput, "/usr/local/bin/gh")
    await user.click(within(ghCard).getByRole("button", { name: "Save" }))

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.toolPaths.gh).toBe("/usr/local/bin/gh")
    })

    // Open logs action
    await user.click(screen.getByRole("button", { name: "Open logs" }))
    expect(onOpenLogs).toHaveBeenCalledTimes(1)

    // Running the setup again deletes nothing, so it does not ask first
    await user.click(screen.getByRole("button", { name: "Run setup again" }))

    await waitFor(async () => {
      const { settings } = await client.call("settings.get", {})
      expect(settings.onboarded).toBe(false)
      expect(onResetOnboarding).toHaveBeenCalledTimes(1)
    })
  })
})
