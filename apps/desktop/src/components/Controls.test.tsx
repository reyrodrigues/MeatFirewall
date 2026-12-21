import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Button, IconButton, SegmentedControl, SplitButton } from "./Button"
import { Checkbox, RadioGroup, Stepper, Toggle } from "./Controls"
import { Input, SearchInput, Select, Textarea } from "./Input"

afterEach(cleanup)

describe("Buttons & SegmentedControl", () => {
  it("handles button click and disabled/loading states", async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <>
        <Button variant="primary" onClick={onClick}>
          Save
        </Button>
        <Button loading onClick={onClick}>
          Saving
        </Button>
        <IconButton aria-label="Refresh" onClick={onClick}>
          R
        </IconButton>
      </>,
    )

    await user.click(screen.getByRole("button", { name: "Save" }))
    await user.click(screen.getByRole("button", { name: "Refresh" }))
    expect(onClick).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("button", { name: "Saving" })).toHaveProperty("disabled", true)
  })

  it("supports SplitButton primary and menu actions", async () => {
    const user = userEvent.setup()
    const onPrimary = vi.fn()
    const onMenu = vi.fn()
    render(
      <SplitButton label="Publish" onPrimaryClick={onPrimary} onMenuClick={onMenu} />,
    )
    await user.click(screen.getByRole("button", { name: "Publish" }))
    await user.click(screen.getByRole("button", { name: "More options" }))
    expect(onPrimary).toHaveBeenCalledTimes(1)
    expect(onMenu).toHaveBeenCalledTimes(1)
  })

  it("supports arrow-key navigation in SegmentedControl", async () => {
    const user = userEvent.setup()
    function Harness() {
      const [val, setVal] = useState("low")
      return (
        <SegmentedControl
          aria-label="Effort"
          value={val}
          onChange={setVal}
          options={[
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ]}
        />
      )
    }
    render(<Harness />)
    const low = screen.getByRole("radio", { name: "Low" })
    low.focus()
    await user.keyboard("{ArrowRight}")
    expect(screen.getByRole("radio", { name: "Medium" }).getAttribute("aria-checked")).toBe("true")
    await user.keyboard("{End}")
    expect(screen.getByRole("radio", { name: "High" }).getAttribute("aria-checked")).toBe("true")
    await user.keyboard("{Home}")
    expect(screen.getByRole("radio", { name: "Low" }).getAttribute("aria-checked")).toBe("true")
  })
})

describe("Form inputs & controls", () => {
  it("renders Input, Textarea, Select with error state and SearchInput clear button", async () => {
    const user = userEvent.setup()
    function Harness() {
      const [q, setQ] = useState("claude")
      return (
        <>
          <SearchInput aria-label="Filter models" value={q} onValueChange={setQ} />
          <Input label="Endpoint" error="Must use https" defaultValue="http://bad" />
          <Textarea label="Notes" defaultValue="Looks good" />
          <Select
            label="Host"
            defaultValue="openai"
            options={[
              { value: "anthropic", label: "Anthropic" },
              { value: "openai", label: "OpenAI" },
            ]}
          />
        </>
      )
    }
    render(<Harness />)

    const search = screen.getByRole("searchbox", { name: "Filter models" }) as HTMLInputElement
    expect(search.value).toBe("claude")
    await user.click(screen.getByRole("button", { name: "Clear search" }))
    expect(search.value).toBe("")

    const endpoint = screen.getByLabelText("Endpoint")
    expect(endpoint.getAttribute("aria-invalid")).toBe("true")
    expect(screen.getByRole("alert").textContent).toBe("Must use https")
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("Looks good")
    expect((screen.getByLabelText("Host") as HTMLSelectElement).value).toBe("openai")
  })

  it("toggles Checkbox, Toggle, RadioGroup, and respects Stepper bounds", async () => {
    const user = userEvent.setup()
    function Harness() {
      const [checked, setChecked] = useState(false)
      const [on, setOn] = useState(false)
      const [choice, setChoice] = useState("a")
      const [count, setCount] = useState(2)
      return (
        <>
          <Checkbox checked={checked} onChange={setChecked} label="Store in Cloud" />
          <Toggle aria-label="Auto brief" checked={on} onChange={setOn} />
          <RadioGroup
            aria-label="Mode"
            value={choice}
            onChange={setChoice}
            options={[
              { value: "a", title: "Option A" },
              { value: "b", title: "Option B" },
            ]}
          />
          <Stepper aria-label="Concurrency" value={count} onChange={setCount} min={1} max={3} />
        </>
      )
    }
    render(<Harness />)

    const checkbox = screen.getByRole("checkbox", { name: "Store in Cloud" }) as HTMLInputElement
    await user.click(checkbox)
    expect(checkbox.checked).toBe(true)

    const toggle = screen.getByRole("switch", { name: "Auto brief" })
    await user.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("true")

    await user.click(screen.getByRole("radio", { name: "Option B" }))
    expect((screen.getByRole("radio", { name: "Option B" }) as HTMLInputElement).checked).toBe(true)

    const inc = screen.getByRole("button", { name: "Increase Concurrency" })
    const dec = screen.getByRole("button", { name: "Decrease Concurrency" })
    await user.click(inc)
    expect(screen.getByText("3")).toBeTruthy()
    expect(inc).toHaveProperty("disabled", true)
    await user.click(dec)
    await user.click(dec)
    expect(screen.getByText("1")).toBeTruthy()
    expect(dec).toHaveProperty("disabled", true)
  })
})
