import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { OnboardingFlow } from "./OnboardingFlow.tsx"

afterEach(cleanup)

describe("OnboardingFlow", () => {
  test("GitHub, then a model host, then an explicit choice of model", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0, scenario: "new" })
    const onComplete = vi.fn()
    render(
      <CoreProvider client={client}>
        <OnboardingFlow onComplete={onComplete} />
      </CoreProvider>,
    )

    // Step 1: signed out, and coming back from the terminal is enough.
    expect(await screen.findByText("Signed out")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull()
    window.dispatchEvent(new Event("focus"))
    expect(await screen.findByText("Signed in as @sam")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Continue" }))

    // Step 2 starts with a host, as none is connected. Nothing is preselected or recommended.
    await screen.findByRole("heading", { name: "Connect a model host" })
    expect(screen.queryByText(/recommended/i)).toBeNull()
    await user.click(screen.getByRole("button", { name: /^Claude(?! Code)/i }))
    await user.type(screen.getByLabelText(/^API key$/i), "sk-ant-test-key")
    await user.click(screen.getByRole("button", { name: "Test" }))
    await screen.findByText("It works")
    await user.click(screen.getByRole("button", { name: "Save and continue" }))

    await screen.findByText("Claude Opus 5.6")
    const finish = screen.getByRole<HTMLButtonElement>("button", { name: "Finish setup" })
    expect(finish.disabled).toBe(true)
    await user.click(screen.getByRole("radio", { name: /Claude Opus 5\.6/i }))
    await user.click(screen.getByRole("radio", { name: "Extra high" }))
    await user.click(finish)

    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1))
    const { settings } = await client.call("settings.get", {})
    expect(settings.reviewerModel).toMatchObject({ modelId: "claude-opus-5-6", effort: "xhigh" })
    expect(settings.onboarded).toBe(true)
  })

  test("a missing GitHub CLI shows how to install it, and the step can wait", async () => {
    const client = createMockCore({ latencyMs: 0, scenario: "new", ghMissing: true })
    render(
      <CoreProvider client={client}>
        <OnboardingFlow onComplete={() => {}} />
      </CoreProvider>,
    )
    expect(await screen.findByText("brew install gh")).toBeTruthy()
    // GitLab is there for who wants it, and does not get in the way of the others.
    expect(screen.queryByText("brew install glab")).toBeNull()
    await userEvent.setup().click(screen.getByRole("button", { name: "Set up GitLab" }))
    expect(screen.getByText("brew install glab")).toBeTruthy()
    expect(screen.getByText("glab auth login")).toBeTruthy()
    await userEvent.setup().click(screen.getByRole("button", { name: "Skip this step" }))
    await screen.findByRole("heading", { name: "Connect a model host" })
  })
})
