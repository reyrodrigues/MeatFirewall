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
})
