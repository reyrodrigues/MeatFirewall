import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test } from "vitest"
import { createTestCore, deferred, fail, renderWith } from "../testSupport.tsx"
import { ModelsSettingsPage } from "./ModelsSettingsPage.tsx"

afterEach(cleanup)

const prereview = async (core: ReturnType<typeof createTestCore>) => (await core.mock.call("settings.get", {})).settings.prereview

describe("5. loading, errors and lost changes", () => {
  test("controls are disabled until settings load, and nothing claims there are no hosts", async () => {
    const core = createTestCore()
    const gate = deferred()
    for (const m of ["settings.get", "connections.list", "models.list"]) core.over[m] = async (_i, real) => (await gate.promise, real())
    renderWith(core.client, <ModelsSettingsPage />)
    const toggle = screen.getByRole("switch", { name: /Brief the files/ }) as HTMLButtonElement
    expect(toggle.disabled).toBe(true)
    expect((screen.getByRole("button", { name: "Increase Parallel brief calls" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByText(/No model hosts connected/)).toBeNull()
    expect(screen.queryByText(/Connect a host to load models/)).toBeNull()
    gate.release()
    await waitFor(() => expect(toggle.disabled).toBe(false))
  })

  test("all three queries show their error with a retry", async () => {
    const core = createTestCore()
    core.over["settings.get"] = fail("settings broke")
    core.over["connections.list"] = fail("database is locked")
    core.over["models.list"] = fail("models broke")
    renderWith(core.client, <ModelsSettingsPage />)
    await screen.findByText("settings broke")
    await screen.findByText("database is locked")
    await screen.findByText("models broke")
    expect(screen.queryByText(/No model hosts connected/)).toBeNull()
    expect(screen.queryByText(/Connect a host to load models/)).toBeNull()
    delete core.over["connections.list"]
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Retry" })[1]!)
    await screen.findByText("3 configured")
  })

  test("a failed Refresh all still reports what else is broken", async () => {
    const core = createTestCore()
    renderWith(core.client, <ModelsSettingsPage />)
    await screen.findByText("3 configured")
    core.over["connections.list"] = fail("database is locked")
    core.over["models.list"] = fail("models broke")
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh all" }))
    await screen.findByText("database is locked")
  })

  test("two quick changes are both kept", async () => {
    const core = createTestCore()
    await core.mock.call("settings.update", { patch: { prereview: { auto: true, concurrency: 3, maxBriefTokens: 64000 } } })
    renderWith(core.client, <ModelsSettingsPage />)
    const toggle = (await screen.findByRole("switch", { name: /Brief the files/ })) as HTMLButtonElement
    await waitFor(() => expect(toggle.disabled).toBe(false))
    // The refetch after a save is slow.
    core.over["settings.get"] = async (_i, real) => (await new Promise((r) => setTimeout(r, 50)), real())
    fireEvent.click(screen.getByRole("button", { name: "Increase Parallel brief calls" }))
    fireEvent.click(toggle)
    await new Promise((r) => setTimeout(r, 150))
    expect(await prereview(core)).toEqual({ auto: false, concurrency: 4, maxBriefTokens: 64000 })
  })
})

describe("10 and 12. the Models page", () => {
  test("⌘F focuses the filter, Ctrl+F does not", async () => {
    renderWith(createTestCore().client, <ModelsSettingsPage />)
    await screen.findByText("3 configured")
    const filter = screen.getByRole("searchbox", { name: "Filter models" })
    fireEvent.keyDown(window, { key: "f", ctrlKey: true })
    expect(document.activeElement).not.toBe(filter)
    fireEvent.keyDown(window, { key: "f", metaKey: true })
    expect(document.activeElement).toBe(filter)
  })

  test("is not a second padded settings area, and says when a host was last tested", async () => {
    const core = createTestCore()
    await core.mock.call("connections.test", { id: "conn-anthropic" })
    const { container } = renderWith(core.client, <ModelsSettingsPage />)
    await screen.findByText("3 configured")
    expect(container.querySelector(".settings-main")).toBeNull()
    expect([...container.querySelectorAll(".mf-conn__meta")].filter((e) => /· tested \S/.test(e.textContent!)).length).toBe(1)
  })
})
