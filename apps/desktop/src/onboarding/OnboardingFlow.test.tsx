import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { OnboardingFlow } from "./OnboardingFlow.tsx"

afterEach(cleanup)

describe("OnboardingFlow", () => {
  test("Step 1 -> Step 2 -> Step 3 enforces host selection, inline test, explicit model choice, and Step 3 slot", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0, scenario: "no-model" })
    const onComplete = vi.fn()

    render(
      <CoreProvider client={client}>
        <OnboardingFlow
          onComplete={onComplete}
          renderStep3={({ onBack, onComplete: finish }) => (
            <div data-testid="custom-step-3">
              <h2>Custom Hooks Step</h2>
              <button type="button" onClick={onBack}>
                Back to models
              </button>
              <button type="button" onClick={() => void finish()}>
                Complete hooks
              </button>
            </div>
          )}
        />
      </CoreProvider>,
    )

    // Step 1: no host preselected, no recommended badge, hidden presets omitted
    expect(screen.getByText(/Step 1 of 3/i)).toBeTruthy()
    expect(screen.queryByText(/recommended/i)).toBeNull()
    expect(screen.queryByText("Z.ai Coding Plan")).toBeNull()

    // Choose Claude, enter key, test inline, and continue
    await user.click(screen.getByRole("button", { name: /^Claude/i }))
    await user.type(screen.getByLabelText(/^API key$/i), "sk-ant-test-key")
    await user.click(screen.getByRole("button", { name: /Test connection/i }))

    await waitFor(() => {
      expect(screen.getByText(/Connection succeeded/i)).toBeTruthy()
      expect(screen.getByText(/212 ms/i)).toBeTruthy()
    })

    await user.click(screen.getByRole("button", { name: /Save & continue/i }))

    // Step 2: live models loaded, no model preselected, Continue is disabled until a model is chosen (§6 #11)
    await waitFor(() => {
      expect(screen.getByText(/Step 2 of 3/i)).toBeTruthy()
      expect(screen.getByText("Claude Opus 5.6")).toBeTruthy()
    })
    expect(screen.queryByText(/recommended/i)).toBeNull()
    expect(screen.getByText(/Loaded from Claude/i)).toBeTruthy()

    const continueBtn = screen.getByRole("button", { name: /Continue →/i }) as HTMLButtonElement
    expect(continueBtn.disabled).toBe(true)

    // Pick Claude Opus 5.6 and select Extra high effort
    await user.click(screen.getByRole("radio", { name: /Claude Opus 5\.6/i }))
    expect(continueBtn.disabled).toBe(false)

    await user.click(screen.getByRole("radio", { name: "Extra high" }))
    await user.click(continueBtn)

    // Step 3 slot is rendered
    await waitFor(() => {
      expect(screen.getByTestId("custom-step-3")).toBeTruthy()
    })

    // Verify reviewerModel was saved with chosen effort
    const { settings: afterStep2 } = await client.call("settings.get", {})
    expect(afterStep2.reviewerModel).toMatchObject({
      modelId: "claude-opus-5-6",
      effort: "xhigh",
    })

    // Complete Step 3 -> sets onboarded = true and invokes onComplete
    await user.click(screen.getByRole("button", { name: /Complete hooks/i }))
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledTimes(1)
    })

    const { settings: finalSettings } = await client.call("settings.get", {})
    expect(finalSettings.onboarded).toBe(true)
  })
})
