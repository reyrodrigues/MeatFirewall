import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { StrictMode, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Button } from "./Button"
import { Input, Select, Textarea } from "./Input"
import { Modal } from "./Modal"
import { Popover } from "./Popover"

afterEach(cleanup)
const escape = (target: Element, init: KeyboardEventInit = {}) => fireEvent.keyDown(target, { key: "Escape", ...init })

describe("Modal focus", () => {
  it("keeps an autoFocus field, also under StrictMode", () => {
    render(
      <StrictMode>
        <Modal open onClose={() => {}} title="t">
          <input aria-label="first" />
          <textarea aria-label="note" autoFocus />
        </Modal>
      </StrictMode>,
    )
    expect(document.activeElement).toBe(screen.getByLabelText("note"))
  })

  it("prefers the first field, then the first control that is not Close", () => {
    const view = render(
      <Modal open onClose={() => {}} title="t">
        <Button>Before</Button>
        <input type="checkbox" aria-label="box" />
        <input aria-label="name" />
      </Modal>,
    )
    expect(document.activeElement).toBe(screen.getByLabelText("name"))
    view.unmount()
    render(
      <Modal open onClose={() => {}} title="t">
        <Button>Confirm</Button>
      </Modal>,
    )
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Confirm" }))
  })

  it("returns focus to the opener even when a field took it on open", () => {
    function H() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <Button onClick={() => setOpen(true)}>Launch</Button>
          <Modal open={open} onClose={() => setOpen(false)} title="t">
            <input aria-label="f" autoFocus />
          </Modal>
        </>
      )
    }
    render(<H />)
    const launch = screen.getByRole("button", { name: "Launch" })
    launch.focus()
    fireEvent.click(launch)
    escape(screen.getByLabelText("f"))
    expect(document.activeElement).toBe(launch)
  })

  it("ignores Escape while composing or already handled", () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="t">
        <input aria-label="f" />
        <input aria-label="own" onKeyDown={(e) => e.preventDefault()} />
      </Modal>,
    )
    const field = screen.getByLabelText("f")
    escape(field, { isComposing: true })
    escape(field, { keyCode: 229 })
    escape(screen.getByLabelText("own"))
    expect(onClose).not.toHaveBeenCalled()
    escape(field)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("closes only the popover on Escape inside a dialog", () => {
    const onClose = vi.fn()
    render(
      <Modal open onClose={onClose} title="t">
        <Popover aria-label="pop" trigger={({ toggle }) => <button onClick={toggle}>Open</button>}>
          <input aria-label="in popover" />
        </Popover>
      </Modal>,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open" }))
    const field = screen.getByLabelText("in popover")
    escape(field, { isComposing: true })
    expect(screen.queryByLabelText("in popover")).toBeTruthy()
    field.focus()
    escape(field)
    expect(screen.queryByLabelText("in popover")).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open" }))
    expect(onClose).not.toHaveBeenCalled()
  })

  it("does not close by backdrop when it holds a field, and does without one", () => {
    const onClose = vi.fn()
    const view = render(
      <Modal open onClose={onClose} title="t">
        <textarea aria-label="f" />
      </Modal>,
    )
    const backdrop = () => document.querySelector(".mf-modal-backdrop")!
    expect(fireEvent.mouseDown(backdrop())).toBe(false) // prevented: focus stays in the field
    expect(onClose).not.toHaveBeenCalled()
    view.rerender(
      <Modal open onClose={onClose} title="t">
        text only
      </Modal>,
    )
    fireEvent.mouseDown(backdrop())
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe.each([
  ["Input", (error?: string) => <Input aria-label="f" error={error} />],
  ["Textarea", (error?: string) => <Textarea aria-label="f" error={error} />],
  [
    "Select",
    (error?: string) => (
      <Select
        aria-label="f"
        error={error}
        options={[
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ]}
      />
    ),
  ],
])("%s without label or help", (_name, field) => {
  it("is the same element, still focused, when an error appears", () => {
    const view = render(field())
    const el = screen.getByLabelText("f") as HTMLInputElement
    el.focus()
    fireEvent.change(el, { target: { value: "b" } })
    view.rerender(field("Wrong"))
    expect(screen.getByLabelText("f")).toBe(el)
    expect(el.value).toBe("b")
    expect(document.activeElement).toBe(el)
  })
})
