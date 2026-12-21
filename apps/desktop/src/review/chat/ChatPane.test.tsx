import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ChatPane } from "./ChatPane.tsx"
import { ScriptedCore } from "./testing/scriptedCore.ts"

beforeEach(() => localStorage?.clear?.())
afterEach(cleanup)
const settle = () => act(() => new Promise((r) => setTimeout(r, 40)))

describe("ChatPane", () => {
  it("shows history, then the empty state for a file without any", async () => {
    const core = new ScriptedCore()
    core.add({ prId: "p", path: "a.ts", role: "user", text: "earlier", status: "done" })
    const view = render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    expect(screen.getByText("earlier")).toBeTruthy()
    view.rerender(<ChatPane core={core} prId="p" path="b.ts" />)
    await settle()
    expect(screen.queryByText("earlier")).toBeNull()
    expect(screen.getByRole("button", { name: "What tests should cover this?" })).toBeTruthy()
  })

  it("sends the chunk and model, and tells the parent", async () => {
    const core = new ScriptedCore()
    const onSend = vi.fn()
    const model = { connectionId: "c", modelId: "m", effort: "high" }
    render(<ChatPane core={core} prId="p" path="a.ts" chunkIndex={3} model={model} onSend={onSend} />)
    await settle()
    const box = screen.getByRole("textbox")
    fireEvent.input(box, { target: { value: "  why?  \n" } })
    fireEvent.keyDown(box, { key: "Enter" })
    await settle()
    expect(core.calls.find((c) => c.method === "chat.send")?.input).toEqual({ prId: "p", path: "a.ts", text: "  why?", chunkIndex: 3, model })
    expect(onSend).toHaveBeenCalledOnce()
    expect(screen.getByRole("article", { name: "You" }).textContent).toContain("chunk 4")
  })

  it("renders no raw HTML or images from the model", async () => {
    const core = new ScriptedCore()
    core.add({ prId: "p", path: "a.ts", role: "assistant", status: "done", text: '<script>x()</script>\n\n<img src=x>\n\n![i](https://e.vil/x.png)\n\n[a](javascript:x) `src/b.ts:4`' })
    const onOpenFile = vi.fn()
    const view = render(<ChatPane core={core} prId="p" path="a.ts" onOpenFile={onOpenFile} />)
    await settle()
    expect(view.container.querySelector(".mfc-md img, .mfc-md a, .mfc-md script")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts:4" }))
    expect(onOpenFile).toHaveBeenCalledWith("src/b.ts", 4)
  })

  it("does not leave an answer streaming after the core restarts", async () => {
    const core = new ScriptedCore()
    core.add({ prId: "p", path: "a.ts", role: "user", text: "why?", status: "done" })
    const view = render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    let saved = "", unsaved = ""
    act(() => {
      saved = core.answer("p", "a.ts")
      core.delta(saved, "half an ")
      unsaved = core.answer("p", "a.ts")
      core.delta(unsaved, "never stored")
    })
    await settle()
    expect(screen.getByRole("button", { name: "Stop the reviewer" })).toBeTruthy()

    act(() => core.setState("restarting"))
    // What the next process finds: one answer it marks stopped, one that never reached the disk.
    Object.assign(core.history.find((m) => m.id === saved)!, { status: "stopped", text: "half" })
    core.history.splice(core.history.findIndex((m) => m.id === unsaved), 1)
    const lists = () => core.calls.filter((c) => c.method === "chat.list").length
    const before = lists()
    act(() => core.setState("running"))
    await settle()

    expect(lists()).toBe(before + 1)
    expect(screen.queryByRole("button", { name: "Stop the reviewer" })).toBeNull()
    expect(view.container.querySelectorAll('[data-status="stopped"]')).toHaveLength(2)
    // Text already on screen is not taken away.
    expect(view.container.textContent).toContain("half an")
    expect(view.container.textContent).toContain("never stored")
  })

  it("settles a thread that was not open when the core restarted", async () => {
    const core = new ScriptedCore()
    const view = render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    let id = ""
    act(() => { id = core.answer("p", "a.ts") })
    await settle()
    view.rerender(<ChatPane core={core} prId="p" path="b.ts" />)
    act(() => core.setState("restarting"))
    core.history.find((m) => m.id === id)!.status = "stopped"
    act(() => core.setState("running"))
    view.rerender(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    expect(screen.queryByRole("button", { name: "Stop the reviewer" })).toBeNull()
  })
})
