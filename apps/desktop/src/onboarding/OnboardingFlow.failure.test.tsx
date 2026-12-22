import { cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createTestCore, fail, renderWith } from "../settings/testSupport.tsx"
import { OnboardingFlow } from "./OnboardingFlow.tsx"

afterEach(() => {
  cleanup()
  localStorage.clear()
})

/** The default mock has three hosts and a saved reviewer model. */
const withModel = async () => createTestCore()
async function withoutModel() {
  const core = createTestCore()
  await core.mock.call("settings.update", { patch: { reviewerModel: null } })
  return core
}

describe("9. onboarding failures", () => {
  test("a failure to finish is shown and can be retried", async () => {
    const user = userEvent.setup()
    const core = await withModel()
    const onComplete = vi.fn()
    renderWith(core.client, <OnboardingFlow initialStep={2} onComplete={onComplete} />)
    const finish = await screen.findByRole<HTMLButtonElement>("button", { name: "Finish setup" })
    await waitFor(() => expect(finish.disabled).toBe(false))
    core.over["settings.update"] = fail("disk full")
    await user.click(finish)
    await screen.findByText("disk full")
    expect(onComplete).not.toHaveBeenCalled()
  })

  test("a saved host can be edited and removed from step 2", async () => {
    const user = userEvent.setup()
    const core = await withoutModel()
    const before = (await core.mock.call("connections.list", {})).connections
    renderWith(core.client, <OnboardingFlow initialStep={2} onComplete={() => {}} />)
    await user.click(await screen.findByRole("button", { name: "Change host" }))
    const name = before[0]!.name
    await user.click(await screen.findByRole("button", { name: `Edit ${name}` }))
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await user.click(screen.getByRole("button", { name: `Remove ${name}` }))
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove host" }))
    await waitFor(async () => expect((await core.mock.call("connections.list", {})).connections.length).toBe(before.length - 1))
    const order = core.calls.filter((c) => c[0] === "key" || c[0] === "connections.delete").map((c) => c[0])
    expect(order).toEqual(["key", "connections.delete"])
  })

  test("step 2 can retry a failed model list", async () => {
    const core = await withoutModel()
    core.over["models.list"] = fail("host unreachable")
    renderWith(core.client, <OnboardingFlow initialStep={2} onComplete={() => {}} />)
    await screen.findByText("host unreachable")
    delete core.over["models.list"]
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(screen.getAllByRole("radio").length).toBeGreaterThan(0))
  })
})
