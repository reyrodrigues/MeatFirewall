import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CoreProvider } from "../../bridge/index.tsx"
import { createMockCore } from "../../bridge/mock/index.ts"
import { ModelsSettingsPage } from "./ModelsSettingsPage.tsx"

afterEach(cleanup)

describe("ModelsSettingsPage", () => {
  test("renders live connections, dynamic effort levels, 16k reasoning max tokens, and no Recommended badges", async () => {
    const client = createMockCore({ latencyMs: 0 })
    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText("3 configured")).toBeTruthy()
    })

    // No recommended badges or Neon AI Gateway placeholder (§7.1)
    expect(screen.queryByText(/recommended/i)).toBeNull()
    expect(screen.queryByText(/Neon AI Gateway/i)).toBeNull()

    // Default max tokens is 16,000 and labelled as including reasoning (§3)
    expect(screen.getByText("Max tokens per brief")).toBeTruthy()
    expect(screen.getByText("16,000")).toBeTruthy()

    // Default reviewer model is Claude Sonnet 5.6 -> 5 dynamic effort levels
    const effortGroup = screen.getByRole("radiogroup", { name: /Default effort level/i })
    expect(within(effortGroup).getByRole("radio", { name: "Extra high" })).toBeTruthy()
    expect(within(effortGroup).getByRole("radio", { name: "Max" })).toBeTruthy()

    // Unknown context/tools shown as Unknown for Ollama model in catalogue
    expect(screen.getByText("Context: Unknown")).toBeTruthy()
    expect(screen.getByText("Tools: Unknown")).toBeTruthy()
  })

  test("host picker groups visible presets, shows privacy/notes/termsWarning, and gates Qwen Token Plan", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => expect(screen.getByText("3 configured")).toBeTruthy())

    await user.click(screen.getByRole("button", { name: /Add connection/i }))
    const dialog = screen.getByRole("dialog", { name: /Add model connection/i })

    // Groups from §4.5 are present, in the order Rey chose
    const labels = [...within(dialog).getByTestId("host-picker").querySelectorAll(".mf-host-group__label")].map((e) => e.textContent)
    expect(labels).toEqual(["Frontier", "Agents on this computer", "Coding plans", "Many models, one key", "Europe", "Chinese model makers", "Other clouds", "Your own"])
    expect(within(dialog).getByText("Frontier")).toBeTruthy()
    expect(within(dialog).getByText("Other clouds")).toBeTruthy()
    expect(within(dialog).getByText("Europe")).toBeTruthy()
    expect(within(dialog).getByText("Chinese model makers")).toBeTruthy()
    expect(within(dialog).getByText("Coding plans")).toBeTruthy()
    expect(within(dialog).getByText("Your own")).toBeTruthy()

    // Every plan is offered; those whose terms rule this app out say so on the card.
    const card = (name: RegExp) => within(dialog).getByRole("button", { name })
    for (const name of [/Qwen Token Plan/, /Z\.ai Coding Plan/]) expect(within(card(name)).getByText("Terms")).toBeTruthy()
    for (const name of [/Kimi Coding Plan/, /Mistral Vibe/]) expect(within(card(name)).queryByText("Terms")).toBeNull()

    // No recommended badge in host picker
    expect(within(dialog).queryByText(/recommended/i)).toBeNull()

    // Pick Qwen Token Plan -> shows termsWarning, privacy, and notes
    await user.click(within(dialog).getByRole("button", { name: /Qwen Token Plan/i }))
    expect(within(dialog).getByText(/forbids custom application backends/i)).toBeTruthy()
    expect(within(dialog).getByText(/Set by your Alibaba Cloud account\./i)).toBeTruthy()
    expect(within(dialog).getByText(/Needs a Token Plan key/i)).toBeTruthy()

    // Enter API key without confirming terms -> blocked by confirmation gate
    await user.type(within(dialog).getByLabelText(/^API key$/i), "sk-sp-test-key")
    await user.click(within(dialog).getByRole("button", { name: /Save connection/i }))
    expect(
      within(dialog).getByText(/Confirm that you have read the terms warning before enabling this host/i),
    ).toBeTruthy()

    // Check confirmation box -> saving succeeds
    await user.click(
      within(dialog).getByRole("checkbox", { name: /I have read the terms warning for Qwen Token Plan/i }),
    )
    await user.click(within(dialog).getByRole("button", { name: /Save connection/i }))

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Add model connection/i })).toBeNull()
      expect(screen.getByText("4 configured")).toBeTruthy()
    })
  })

  test("rejects plain http for public hosts and allows plain http for private/localhost addresses", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => expect(screen.getByText("3 configured")).toBeTruthy())

    await user.click(screen.getByRole("button", { name: /Add connection/i }))
    const dialog = screen.getByRole("dialog", { name: /Add model connection/i })

    await user.click(within(dialog).getByRole("button", { name: /Other endpoint/i }))
    const urlInput = within(dialog).getByLabelText(/Base URL/i)

    // Public plain http is rejected
    await user.type(urlInput, "http://api.public-host.example/v1")
    await user.click(within(dialog).getByRole("button", { name: /Save connection/i }))
    expect(
      within(dialog).getByText(/Plain http is allowed only for this computer and private networks/i),
    ).toBeTruthy()

    // Private IP plain http is allowed
    await user.clear(urlInput)
    await user.type(urlInput, "http://192.168.1.42:8080/v1")
    await user.click(within(dialog).getByRole("button", { name: /Save connection/i }))

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Add model connection/i })).toBeNull()
      expect(screen.getByText("4 configured")).toBeTruthy()
    })
  })

  test("changing base URL on edit requires re-entering the API key", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => expect(screen.getByText("3 configured")).toBeTruthy())

    // Edit Claude (first connection, hasKey: true)
    const editButtons = screen.getAllByRole("button", { name: "Edit" })
    await user.click(editButtons[0]!)

    const dialog = screen.getByRole("dialog", { name: /Edit Claude/i })
    const urlInput = within(dialog).getByLabelText(/Base URL/i)

    // Change base URL without entering a new API key
    await user.clear(urlInput)
    await user.type(urlInput, "https://proxy.example.com/anthropic")

    expect(
      within(dialog).getByText(/Changing the address requires entering the API key again/i),
    ).toBeTruthy()

    // Clicking Save stays open because key is required
    await user.click(within(dialog).getByRole("button", { name: /Save changes/i }))
    expect(screen.getByRole("dialog", { name: /Edit Claude/i })).toBeTruthy()

    // Re-enter API key -> Save succeeds
    await user.type(within(dialog).getByLabelText(/^API key$/i), "sk-ant-new-key")
    await user.click(within(dialog).getByRole("button", { name: /Save changes/i }))

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Edit Claude/i })).toBeNull()
    })
  })

  test("inline test connection shows error under relevant field and delete requires confirmation", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0, scenario: "offline" })

    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => expect(screen.getByText("3 configured")).toBeTruthy())

    // Add OpenAI connection in offline scenario -> Test connection puts network error under Base URL
    await user.click(screen.getByRole("button", { name: /Add connection/i }))
    const dialog = screen.getByRole("dialog", { name: /Add model connection/i })
    await user.click(within(dialog).getByRole("button", { name: /^OpenAI/i }))
    await user.type(within(dialog).getByLabelText(/^API key$/i), "sk-test-123")
    await user.click(within(dialog).getByRole("button", { name: /Test connection/i }))

    await waitFor(() => {
      const urlInput = within(dialog).getByLabelText(/Base URL/i)
      expect(urlInput.getAttribute("aria-invalid")).toBe("true")
      expect(within(dialog).getByText(/Can't reach the host/i)).toBeTruthy()
    })

    // Cancel cleans up the temp connection created during testing
    await user.click(within(dialog).getByRole("button", { name: /Cancel/i }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Add model connection/i })).toBeNull()
      expect(screen.getByText("3 configured")).toBeTruthy()
    })

    // Delete connection with confirmation
    await user.click(screen.getByRole("button", { name: /Delete Ollama/i }))
    const deleteDialog = screen.getByRole("dialog", { name: /Delete Ollama\?/i })
    await user.click(within(deleteDialog).getByRole("button", { name: /Delete connection/i }))

    await waitFor(() => {
      expect(screen.getByText("2 configured")).toBeTruthy()
    })
  })

  test("Test -> Cancel on new connection clears Keychain key before deleting temp connection", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const events: string[] = []
    const origSetKey = client.setConnectionKey.bind(client)
    const origCall = client.call.bind(client)
    client.setConnectionKey = vi.fn(async (id, key) => {
      events.push(`setKey:${id}:${key === null ? "null" : "set"}`)
      return origSetKey(id, key)
    })
    client.call = (async (method, input) => {
      if (method === "connections.delete") {
        events.push(`delete:${(input as { id: string }).id}`)
      }
      return origCall(method, input)
    }) as typeof client.call

    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => expect(screen.getByText("3 configured")).toBeTruthy())

    await user.click(screen.getByRole("button", { name: /Add connection/i }))
    const dialog = screen.getByRole("dialog", { name: /Add model connection/i })
    await user.click(within(dialog).getByRole("button", { name: /^OpenAI/i }))
    await user.type(within(dialog).getByLabelText(/^API key$/i), "sk-temp-key")
    await user.click(within(dialog).getByRole("button", { name: /Test connection/i }))

    await waitFor(() => {
      expect(within(dialog).getByText(/Connection succeeded/i)).toBeTruthy()
    })

    await user.click(within(dialog).getByRole("button", { name: /Cancel/i }))

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Add model connection/i })).toBeNull()
      expect(screen.getByText("3 configured")).toBeTruthy()
    })

    // Key must be cleared (setConnectionKey(tempId, null)) strictly before connections.delete(tempId)
    const nullIdx = events.findIndex((e) => e.endsWith(":null"))
    const delIdx = events.findIndex((e) => e.startsWith("delete:"))
    expect(nullIdx).toBeGreaterThan(-1)
    expect(delIdx).toBeGreaterThan(nullIdx)
  })

  test("editing URL + key, clicking Test, then Cancel leaves existing connection unchanged", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const setKeyCalls: Array<{ id: string; key: string | null }> = []
    const origSetKey = client.setConnectionKey.bind(client)
    client.setConnectionKey = vi.fn(async (id, key) => {
      setKeyCalls.push({ id, key })
      return origSetKey(id, key)
    })

    render(
      <CoreProvider client={client}>
        <ModelsSettingsPage />
      </CoreProvider>,
    )

    await waitFor(() => expect(screen.getByText("3 configured")).toBeTruthy())

    const editButtons = screen.getAllByRole("button", { name: "Edit" })
    await user.click(editButtons[0]!)
    const dialog = screen.getByRole("dialog", { name: /Edit Claude/i })

    const urlInput = within(dialog).getByLabelText(/Base URL/i)
    await user.clear(urlInput)
    await user.type(urlInput, "https://proxy.example.com/anthropic")
    await user.type(within(dialog).getByLabelText(/^API key$/i), "sk-ant-edited-test")
    await user.click(within(dialog).getByRole("button", { name: /Test connection/i }))

    await waitFor(() => {
      expect(within(dialog).getByText(/Connection succeeded/i)).toBeTruthy()
    })

    await user.click(within(dialog).getByRole("button", { name: /Cancel/i }))
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Edit Claude/i })).toBeNull()
    })

    // Existing Claude connection must be completely untouched, and temp key was cleared
    const { connections } = await client.call("connections.list", {})
    expect(connections).toHaveLength(3)
    const claude = connections.find((c) => c.id === "conn-anthropic")
    expect(claude?.baseUrl).toBe("https://api.anthropic.com")
    expect(setKeyCalls.some((c) => c.id === "conn-anthropic")).toBe(false)
    expect(setKeyCalls.some((c) => c.id !== "conn-anthropic" && c.key === null)).toBe(true)
  })
})
