import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test } from "vitest"
import { createTestCore, deferred, fail, renderWith } from "../testSupport.tsx"
import { ModelsSettingsPage } from "./ModelsSettingsPage.tsx"

afterEach(cleanup)

const hosts = (n: number) => waitFor(() => expect(document.querySelectorAll(".mf-conn").length).toBe(n))

const prereview = async (core: ReturnType<typeof createTestCore>) => (await core.mock.call("settings.get", {})).settings.prereview

describe("5. loading, errors and lost changes", () => {
  test("controls are disabled until settings load, and nothing claims there are no hosts", async () => {
    const core = createTestCore()
    const gate = deferred()
    for (const m of ["settings.get", "connections.list", "models.list"]) core.over[m] = async (_i, real) => (await gate.promise, real())
    renderWith(core.client, <ModelsSettingsPage />)
    const toggle = screen.getByRole("switch", { name: /Brief the files/ }) as HTMLButtonElement
    expect(toggle.disabled).toBe(true)
    expect((screen.getByRole("button", { name: "Increase Files briefed at the same time" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByText(/No model hosts yet/)).toBeNull()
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
    expect(screen.queryByText(/No model hosts yet/)).toBeNull()
    delete core.over["connections.list"]
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Retry" })[1]!)
    await hosts(3)
  })

  test("a failed refresh still reports what else is broken", async () => {
    const core = createTestCore()
    renderWith(core.client, <ModelsSettingsPage />)
    await hosts(3)
    core.over["connections.list"] = fail("database is locked")
    core.over["models.list"] = fail("models broke")
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh models" }))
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
    fireEvent.click(screen.getByRole("button", { name: "Increase Files briefed at the same time" }))
    fireEvent.click(toggle)
    await new Promise((r) => setTimeout(r, 150))
    expect(await prereview(core)).toEqual({ auto: false, concurrency: 4, maxBriefTokens: 64000 })
  })
})

describe("10 and 12. the Models page", () => {
  test("a host whose models could not be loaded says so on its own row", async () => {
    const core = createTestCore()
    core.over["models.list"] = async (_i, real) => ({
      ...(await real()),
      errors: [{ connectionId: "conn-ollama", message: "Connection refused" }],
    })
    const { container } = renderWith(core.client, <ModelsSettingsPage />)
    const alert = await screen.findByText(/Its models could not be loaded: Connection refused/)
    expect(alert.closest(".mf-conn-item")!.textContent).toContain("Ollama")
    expect(container.querySelectorAll(".mf-conn__error").length).toBe(1)
  })

  test("is not a second padded settings area, and says which hosts were never tested", async () => {
    const core = createTestCore()
    await core.mock.call("connections.test", { id: "conn-anthropic" })
    const { container } = renderWith(core.client, <ModelsSettingsPage />)
    await hosts(3)
    expect(container.querySelector(".settings-main")).toBeNull()
    expect([...container.querySelectorAll(".mf-conn__meta")].map((e) => /not tested/.test(e.textContent))).toEqual([false, true, true])
  })
})
