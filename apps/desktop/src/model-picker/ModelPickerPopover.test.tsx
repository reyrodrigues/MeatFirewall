import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { ModelRef } from "@meatfirewall/shared"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { ModelPickerPopover } from "./ModelPickerPopover.tsx"
import { formatContextWindow, formatToolsCapability } from "./modelUtils.ts"

afterEach(cleanup)

function Harness({ initial = null, onPick }: { initial?: ModelRef | null; onPick?: (ref: ModelRef) => void }) {
  const [value, setValue] = useState<ModelRef | null>(initial)
  return (
    <ModelPickerPopover
      value={value}
      onChange={(next) => {
        setValue(next)
        onPick?.(next)
      }}
    />
  )
}

describe("modelUtils", () => {
  test("formats unknown context window and unknown tools capability as Unknown", () => {
    expect(formatContextWindow(null)).toBe("Unknown")
    expect(formatContextWindow(0)).toBe("Unknown")
    expect(formatContextWindow(200_000)).toBe("200k")
    expect(formatContextWindow(1_000_000)).toBe("1M")
    expect(formatToolsCapability(null)).toBe("Unknown")
    expect(formatToolsCapability(true)).toBe("Tools")
    expect(formatToolsCapability(false)).toBe("No tools")
  })
})

describe("ModelPickerPopover", () => {
  test("shows live models, dynamic effort levels, unknown capabilities, and no Recommended badges", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onPick = vi.fn()

    render(
      <CoreProvider client={client}>
        <Harness onPick={onPick} />
      </CoreProvider>,
    )

    const trigger = screen.getByRole("button", { name: /Reviewer model:/i })
    await user.click(trigger)

    await waitFor(() => {
      expect(screen.getByText("Claude Opus 5.6")).toBeTruthy()
    })

    // No recommended badges anywhere (§7.1)
    expect(screen.queryByText(/recommended/i)).toBeNull()

    // Ollama model has null contextWindow and null tools -> shown as Unknown (§4.5)
    expect(screen.getByText("Qwen3 Coder 32B")).toBeTruthy()
    expect(screen.getByRole("img", { name: "Context unknown" })).toBeTruthy()
    expect(screen.getByRole("img", { name: "Tools unknown" })).toBeTruthy()

    // Select Claude Opus 5.6 (5 effort levels: low, medium, high, xhigh, max)
    const opusRadio = screen.getByRole("radio", { name: /Claude Opus 5\.6/i })
    await user.click(opusRadio)

    expect(onPick).toHaveBeenLastCalledWith({
      connectionId: "conn-anthropic",
      modelId: "claude-opus-5-6",
      effort: "high",
    })

    // Dynamic 5-level effort selector appears
    const effortGroup = screen.getByRole("radiogroup", { name: /Effort level for Claude Opus 5\.6/i })
    expect(effortGroup).toBeTruthy()
    expect(screen.getByRole("radio", { name: "Extra high" })).toBeTruthy()
    expect(screen.getByRole("radio", { name: "Max" })).toBeTruthy()

    await user.click(screen.getByRole("radio", { name: "Max" }))
    expect(onPick).toHaveBeenLastCalledWith({
      connectionId: "conn-anthropic",
      modelId: "claude-opus-5-6",
      effort: "max",
    })

    // Select DeepSeek V4.1 (3 effort levels: low, medium, high — no Max)
    await user.click(screen.getByRole("radio", { name: /DeepSeek V4\.1/i }))
    expect(screen.getByRole("radiogroup", { name: /Effort level for DeepSeek V4\.1/i })).toBeTruthy()
    expect(screen.queryByRole("radio", { name: "Max" })).toBeNull()
  })

  test("supports search filtering and keyboard arrow navigation", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const onPick = vi.fn()

    render(
      <CoreProvider client={client}>
        <Harness onPick={onPick} />
      </CoreProvider>,
    )

    await user.click(screen.getByRole("button", { name: /Reviewer model:/i }))
    await waitFor(() => expect(screen.getByText("Claude Opus 5.6")).toBeTruthy())

    const firstRadio = screen.getByRole("radio", { name: /Claude Opus 5\.6/i })
    firstRadio.focus()
    await user.keyboard("{ArrowDown}")
    expect(onPick).not.toHaveBeenCalled()
    await user.keyboard("{Enter}")

    expect(onPick).toHaveBeenLastCalledWith({
      connectionId: "conn-anthropic",
      modelId: "claude-sonnet-5-6",
      effort: "high",
    })

    // Filter by host name
    const search = screen.getByRole("searchbox")
    await user.type(search, "ollama")
    expect(screen.getByText("Qwen3 Coder 32B")).toBeTruthy()
    expect(screen.queryByText("Claude Opus 5.6")).toBeNull()

    // Escape closes popover
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog", { name: /Choose reviewer model/i })).toBeNull()
  })
})
