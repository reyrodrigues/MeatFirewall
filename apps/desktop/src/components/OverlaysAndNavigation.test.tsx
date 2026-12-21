import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Button } from "./Button"
import { ComponentShowcase } from "./ComponentShowcase"
import { EmptyState, ErrorBanner, NoticeBanner } from "./Feedback"
import { Input } from "./Input"
import { Modal } from "./Modal"
import { SidebarNav, Tabs } from "./Navigation"
import { Popover } from "./Popover"
import { Kbd, Tooltip } from "./Tooltip"

afterEach(cleanup)

describe("Modal, Popover, Navigation, Feedback & Showcase", () => {
  it("opens Modal, closes on Escape, and restores focus", async () => {
    const user = userEvent.setup()
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <Button onClick={() => setOpen(true)}>Launch</Button>
          <Modal open={open} onClose={() => setOpen(false)} title="Confirm publish">
            <Button onClick={() => setOpen(false)}>Confirm</Button>
          </Modal>
        </>
      )
    }
    render(<Harness />)

    const trigger = screen.getByRole("button", { name: "Launch" })
    await user.click(trigger)
    expect(screen.getByRole("dialog", { name: "Confirm publish" })).toBeTruthy()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it("does not steal focus from a controlled input inside Modal when parent re-renders with inline onClose", async () => {
    const user = userEvent.setup()
    function Harness() {
      const [open, setOpen] = useState(true)
      const [text, setText] = useState("")
      return (
        <Modal open={open} onClose={() => setOpen(false)} title="Add PR">
          <Input
            label="PR URL"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <Button onClick={() => setOpen(false)}>Add</Button>
        </Modal>
      )
    }
    render(<Harness />)

    const input = screen.getByLabelText("PR URL") as HTMLInputElement
    await user.click(input)
    await user.type(input, "hello world")

    expect(input.value).toBe("hello world")
    expect(document.activeElement).toBe(input)
  })

  it("opens and closes Popover via trigger and Escape", async () => {
    const user = userEvent.setup()
    render(
      <Popover
        aria-label="Model menu"
        trigger={({ toggle, ...aria }) => (
          <Button onClick={toggle} {...aria}>
            Pick model
          </Button>
        )}
      >
        <div>Claude Sonnet</div>
      </Popover>,
    )

    await user.click(screen.getByRole("button", { name: "Pick model" }))
    expect(screen.getByRole("dialog", { name: "Model menu" })).toBeTruthy()
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("dialog", { name: "Model menu" })).toBeNull()
  })

  it("supports keyboard navigation in Tabs and active state in SidebarNav", async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <>
        <Tabs
          aria-label="Review tabs"
          items={[
            { id: "brief", label: "Brief", content: <p>Brief panel</p> },
            { id: "chat", label: "Chat", content: <p>Chat panel</p> },
          ]}
        />
        <SidebarNav
          title="Settings"
          activeId="models"
          onSelect={onSelect}
          items={[
            { id: "models", label: "Models" },
            { id: "review", label: "Review" },
          ]}
        />
      </>,
    )

    const briefTab = screen.getByRole("tab", { name: "Brief" })
    briefTab.focus()
    await user.keyboard("{ArrowRight}")
    expect(screen.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true")
    expect(screen.getByText("Chat panel")).toBeTruthy()

    expect(screen.getByRole("button", { name: "Models" }).getAttribute("aria-current")).toBe("page")
    await user.click(screen.getByRole("button", { name: "Review" }))
    expect(onSelect).toHaveBeenCalledWith("review")
  })

  it("shows Tooltip on focus and hides on Escape, and renders Kbd", async () => {
    const user = userEvent.setup()
    render(
      <>
        <Tooltip content="Filter files" shortcut="⌘F">
          <Button>Filter</Button>
        </Tooltip>
        <Kbd keys={["⌘", "⇧", "M"]} />
      </>,
    )

    await user.tab()
    expect(screen.getByRole("tooltip")).toBeTruthy()
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("tooltip")).toBeNull()
  })

  it("renders Feedback banners and EmptyState", async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(
      <>
        <ErrorBanner title="Failed:" message="Timeout" code="TIMEOUT" onRetry={onRetry} />
        <NoticeBanner variant="info" title="Imported">
          Context loaded
        </NoticeBanner>
        <EmptyState title="No PRs" description="Add a PR to begin" />
      </>,
    )

    expect(screen.getByRole("alert").textContent).toContain("Timeout")
    expect(screen.getByRole("status").textContent).toContain("Context loaded")
    expect(screen.getByText("No PRs")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("renders ComponentShowcase cleanly without errors", () => {
    render(<ComponentShowcase />)
    expect(screen.getByTestId("component-showcase")).toBeTruthy()
    expect(screen.getByText("Severity 3 · Moderate")).toBeTruthy()
    expect(screen.getByText("◆0")).toBeTruthy()
  })
})
