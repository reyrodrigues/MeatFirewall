import { cleanup, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { ModelInfo, ModelRef } from "@meatfirewall/shared"
import { createTestCore, renderWith } from "../settings/testSupport.tsx"
import { ModelListPicker } from "./ModelListPicker.tsx"
import { formatModelRefLabel, resolveEffort } from "./modelUtils.ts"

afterEach(cleanup)

const model = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  connectionId: "c",
  id,
  name: id,
  contextWindow: null,
  maxOutput: null,
  efforts: ["low", "high"],
  defaultEffort: null,
  tools: null,
  ...extra,
})
const models = [model("alpha"), model("beta")]

function Picker({ initial = null, onPick }: { initial?: ModelRef | null; onPick: (r: ModelRef) => void }) {
  const [value, setValue] = useState(initial)
  return <ModelListPicker models={models} connections={[]} value={value} onChange={(n) => (setValue(n), onPick(n))} />
}

describe("3. no default effort from the host", () => {
  test("nothing is invented and unsupported levels are dropped", () => {
    expect(resolveEffort(model("a"))).toBeUndefined()
    expect(resolveEffort(model("a"), "max")).toBeUndefined()
    expect(resolveEffort(model("a"), "high")).toBe("high")
    expect(resolveEffort(model("a", { defaultEffort: "high" }), "max")).toBe("high")
    expect(formatModelRefLabel({ connectionId: "c", modelId: "alpha", effort: "max" }, models, [])).toBe("alpha")
  })

  test("Default is shown as selected, sends no effort, and can be chosen again", async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    renderWith(createTestCore().client, <Picker onPick={onPick} />)
    await user.click(screen.getByRole("radio", { name: /alpha/ }))
    expect(onPick.mock.lastCall![0].effort).toBeUndefined()
    const group = within(screen.getByRole("radiogroup", { name: "Effort level for alpha" }))
    expect(group.getByRole("radio", { name: "Default" }).getAttribute("aria-checked")).toBe("true")
    await user.click(group.getByRole("radio", { name: "High" }))
    expect(onPick.mock.lastCall![0].effort).toBe("high")
    await user.click(group.getByRole("radio", { name: "Default" }))
    expect(onPick.mock.lastCall![0]).toEqual({ connectionId: "c", modelId: "alpha" })
  })
})

describe("10. keyboard", () => {
  test("Tab reaches the list when the selected model is filtered out", async () => {
    const user = userEvent.setup()
    renderWith(createTestCore().client, <Picker initial={{ connectionId: "c", modelId: "alpha" }} onPick={() => {}} />)
    await user.type(screen.getByRole("searchbox"), "beta")
    expect(screen.getByRole("radio", { name: /beta/ }).tabIndex).toBe(0)
  })

  test("arrow keys only move; Enter, Space and click choose", async () => {
    const user = userEvent.setup()
    const onPick = vi.fn()
    renderWith(createTestCore().client, <Picker onPick={onPick} />)
    screen.getByRole("radio", { name: /alpha/ }).focus()
    await user.keyboard("{ArrowDown}")
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: /beta/ }))
    await user.keyboard("{ArrowUp}{ArrowDown}")
    expect(onPick).not.toHaveBeenCalled()
    await user.keyboard("{Enter}")
    expect(onPick.mock.lastCall![0].modelId).toBe("beta")
    await waitFor(() => expect(screen.getByRole("radio", { name: /beta/ }).getAttribute("aria-checked")).toBe("true"))
    screen.getByRole("radio", { name: /alpha/ }).focus()
    await user.keyboard(" ")
    expect(onPick.mock.lastCall![0].modelId).toBe("alpha")
  })
})
