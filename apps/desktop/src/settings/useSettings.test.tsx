import { cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { DataPrivacySettings } from "./DataPrivacySettings.tsx"
import { GeneralSettings } from "./GeneralSettings.tsx"
import { ReviewSettings } from "./ReviewSettings.tsx"
import { createTestCore, deferred, fail, renderWith } from "./testSupport.tsx"

afterEach(cleanup)

const stored = async (core: ReturnType<typeof createTestCore>) => (await core.mock.call("settings.get", {})).settings

describe("6. a failed save", () => {
  test("shows the stored value again and Retry resends the change", async () => {
    const user = userEvent.setup()
    const core = createTestCore()
    renderWith(core.client, <ReviewSettings />)
    const inc = await screen.findByRole("button", { name: "Increase Base time per file" })
    core.over["settings.update"] = fail("disk full")
    await user.click(inc)
    await screen.findByText("disk full")
    expect(screen.getByText("30s")).toBeTruthy()
    delete core.over["settings.update"]
    await user.click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(async () => expect((await stored(core)).autopilot.baseSeconds).toBe(35))
    expect(screen.getByText("35s")).toBeTruthy()
    expect(screen.queryByText("disk full")).toBeNull()
  })

  test("keeps the error of the older change when a newer one is pending or succeeds, without sending it along", async () => {
    const user = userEvent.setup()
    const core = createTestCore()
    renderWith(core.client, <ReviewSettings />)
    const base = await screen.findByRole("button", { name: "Increase Base time per file" })
    const gate = deferred()
    let n = 0
    core.over["settings.update"] = async (_i, real) => {
      if (++n === 1) {
        await gate.promise
        return fail("disk full")()
      }
      return real()
    }
    await user.click(base)
    await user.click(screen.getByRole("button", { name: "Increase Maximum time per file" }))
    gate.release()
    await waitFor(async () => expect((await stored(core)).autopilot.maxSeconds).toBe(330))
    expect((await stored(core)).autopilot.baseSeconds).toBe(30)
    expect(screen.getByText("disk full")).toBeTruthy()
    expect(screen.getByText("30s")).toBeTruthy()
  })

  test("Reset onboarding does not claim success", async () => {
    const user = userEvent.setup()
    const core = createTestCore()
    await core.mock.call("settings.update", { patch: { onboarded: true } })
    const onResetOnboarding = vi.fn()
    renderWith(core.client, <GeneralSettings hostActions={{ onResetOnboarding }} />)
    await user.click(await screen.findByRole("button", { name: "Reset onboarding…" }))
    core.over["settings.update"] = fail("disk full")
    await user.click(screen.getByRole("button", { name: "Confirm reset" }))
    const dialog = within(screen.getByRole("dialog"))
    await dialog.findByText("disk full")
    expect(screen.queryByText(/Onboarding reset\./)).toBeNull()
    expect(onResetOnboarding).not.toHaveBeenCalled()
  })

  test("deleting cloud data does not claim sync was turned off", async () => {
    const user = userEvent.setup()
    const core = createTestCore()
    core.over["settings.update"] = fail("disk full")
    renderWith(core.client, <DataPrivacySettings capabilities={{ cloudAccount: true }} hostActions={{ onDeleteCloudData: async () => {} }} />)
    await user.click(screen.getByRole("button", { name: "Delete cloud data…" }))
    await user.type(screen.getByLabelText("Type DELETE to confirm cloud deletion"), "DELETE")
    await user.click(screen.getByRole("button", { name: "Delete permanently" }))
    await screen.findByText(/could not be turned off/)
    expect(screen.queryByText(/sync has been turned off/)).toBeNull()
  })
})
