import { cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test } from "vitest"
import { AgentsSettings } from "./AgentsSettings.tsx"
import { createTestCore, renderWith } from "./testSupport.tsx"

afterEach(cleanup)

const legacy = (core: ReturnType<typeof createTestCore>) => {
  core.over["agents.status"] = async (_i, real) => {
    const r = await real()
    return { agents: r.agents.map((a: any) => ({ ...a, installed: "legacy" })) }
  }
}
const card = (agent: string) => within(document.querySelector(`[data-agent="${agent}"]`) as HTMLElement)

describe("7. agents", () => {
  test("installing over a legacy hook asks first, naming what is removed; no Remove", async () => {
    const user = userEvent.setup()
    const core = createTestCore()
    legacy(core)
    renderWith(core.client, <AgentsSettings />)
    await screen.findByText("OpenCode")
    expect(card("opencode").queryByRole("button", { name: "Remove" })).toBeNull()
    expect(card("opencode").getByText(/Remove cannot delete the old hook/)).toBeTruthy()
    await user.click(card("opencode").getByRole("button", { name: "Upgrade hook" }))
    const dialog = within(screen.getByRole("dialog"))
    expect(dialog.getByText(/model option/)).toBeTruthy()
    expect(dialog.getByText(/a backup of each changed file/)).toBeTruthy()
    expect(core.calls.some((c) => c[0] === "agents.install")).toBe(false)
    await user.click(dialog.getByRole("button", { name: "Cancel" }))
    expect(core.calls.some((c) => c[0] === "agents.install")).toBe(false)
    await user.click(card("claude-code").getByRole("button", { name: "Upgrade hook" }))
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Replace old hook" }))
    await waitFor(() => expect(core.calls.filter((c) => c[0] === "agents.install").map((c) => c[1].agent)).toEqual(["claude-code"]))
  })

  test("test capture says it only proves our own script works", async () => {
    const core = createTestCore()
    renderWith(core.client, <AgentsSettings />)
    await userEvent.setup().click(screen.getByRole("button", { name: "Test capture" }))
    await screen.findByText(/does not show that any agent/)
  })

  test("does not claim there are no failed events when that is unknown", async () => {
    renderWith(createTestCore().client, <AgentsSettings />)
    await screen.findByText("OpenCode")
    expect(screen.queryByText(/No failed capture events/)).toBeNull()
    expect(screen.queryByText("0 failed")).toBeNull()
  })

  test("refetches the status when a capture arrives", async () => {
    const core = createTestCore()
    renderWith(core.client, <AgentsSettings />)
    await screen.findByText("OpenCode")
    const asked = () => core.calls.filter((c) => c[0] === "agents.status").length
    const before = asked()
    await core.mock.call("agents.testCapture", {})
    ;(core.mock as any).emit?.("capture.received", { prId: "p", title: "t", agent: "opencode" })
    await waitFor(() => expect(asked()).toBeGreaterThan(before))
  })
})
