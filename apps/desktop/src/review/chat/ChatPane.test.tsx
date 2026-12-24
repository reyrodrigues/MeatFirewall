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
    expect(core.calls.find((c) => c.method === "chat.send")?.input).toEqual({
      prId: "p",
      path: "a.ts",
      text: "  why?",
      chunkIndex: 3,
      model,
    })
    expect(onSend).toHaveBeenCalledOnce()
    expect(screen.getByRole("article", { name: "You" }).textContent).toContain("chunk 4")
  })

  it("renders no raw HTML or images from the model", async () => {
    const core = new ScriptedCore()
    core.add({
      prId: "p",
      path: "a.ts",
      role: "assistant",
      status: "done",
      text: "<script>x()</script>\n\n<img src=x>\n\n![i](https://e.vil/x.png)\n\n[a](javascript:x) `src/b.ts:4`",
    })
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
    let saved = "",
      unsaved = ""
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
    Object.assign(
      core.history.find((m) => m.id === saved)!,
      { status: "stopped", text: "half" },
    )
    core.history.splice(
      core.history.findIndex((m) => m.id === unsaved),
      1,
    )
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
    act(() => {
      id = core.answer("p", "a.ts")
    })
    await settle()
    view.rerender(<ChatPane core={core} prId="p" path="b.ts" />)
    act(() => core.setState("restarting"))
    core.history.find((m) => m.id === id)!.status = "stopped"
    act(() => core.setState("running"))
    view.rerender(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    expect(screen.queryByRole("button", { name: "Stop the reviewer" })).toBeNull()
  })

  it("shows the error text of an answer that is otherwise done", async () => {
    const core = new ScriptedCore()
    core.add({
      prId: "p",
      path: "a.ts",
      role: "assistant",
      text: "The bug is that",
      status: "done",
      error: "The answer was cut off at the token limit.",
    })
    render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    expect(screen.getByText("The answer was cut off at the token limit.")).toBeTruthy()
  })

  it("streams the reasoning, then folds it into one line that opens again", async () => {
    const core = new ScriptedCore()
    render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    let id = ""
    const think = (delta: string, reasoningMs: number) =>
      core.emit("chat.reasoning", { prId: "p", path: "a.ts", messageId: id, delta, reasoningMs })
    act(() => {
      id = core.answer("p", "a.ts")
      think("Look at ", 0)
      think("the guard.", 4200)
    })
    await settle()
    expect(screen.getByRole("button", { name: "Thinking for 4 seconds" }).getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText("Look at the guard.")).toBeTruthy()
    act(() => core.delta(id, "It is safe."))
    await settle()
    expect(screen.queryByText("Look at the guard.")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Thought for 4 seconds" }))
    expect(screen.getByText("Look at the guard.")).toBeTruthy()
    // The final copy here lacks the reasoning, as one written by an older version would.
    act(() => core.finish(id))
    await settle()
    expect(screen.getByText("Look at the guard.")).toBeTruthy()
  })

  const stored = () =>
    Object.keys(localStorage)
      .map((k) => localStorage.getItem(k))
      .join("")
  const send = (text: string) => {
    fireEvent.input(screen.getByRole("textbox"), { target: { value: text } })
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
  }

  it("keeps a question in storage until the core has accepted it", async () => {
    const core = new ScriptedCore()
    core.holdSends = true
    render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    send("a long question")
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("")
    expect(stored()).toContain("a long question")
    core.release()
    await settle()
    expect(stored()).not.toContain("a long question")
  })

  const unfinished = (text: string) =>
    localStorage.setItem("mf.sending:p\u0000a.ts", JSON.stringify([{ id: "from-last-run", text, typed: text, at: Date.now() - 1000 }]))

  it("gives back a question the core never received, without sending it", async () => {
    unfinished("never arrived")
    const core = new ScriptedCore()
    core.add({ prId: "p", path: "a.ts", role: "user", text: "never arrived", status: "done", createdAt: Date.now() - 3_600_000 })
    render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("never arrived")
    expect(localStorage.getItem("mf.sending:p\u0000a.ts")).toBeNull()
    expect(core.calls.filter((c) => c.method === "chat.send")).toEqual([])
  })

  it("does not give back a question that did arrive", async () => {
    unfinished("it arrived")
    const core = new ScriptedCore()
    core.add({ prId: "p", path: "a.ts", role: "user", text: "it arrived", status: "done" })
    render(<ChatPane core={core} prId="p" path="a.ts" />)
    await settle()
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("")
    expect(localStorage.getItem("mf.sending:p\u0000a.ts")).toBeNull()
  })
})
