// The browser behaviour is proven in WebKit (e2e/chat); this covers the logic.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TextField, type TextFieldHandle } from "./TextField.tsx"
import { createDraftStore } from "./useDraft.ts"

afterEach(cleanup)
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox")
const type = (value: string) => fireEvent.input(box(), { target: { value } })

describe("TextField", () => {
  it("submits on Enter but not on Shift+Enter or during composition", async () => {
    const onSubmit = vi.fn()
    render(<TextField draftKey="a" onSubmit={onSubmit} />)
    type("hi")
    fireEvent.keyDown(box(), { key: "Enter", shiftKey: true })
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true })
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(box(), { key: "Enter", repeat: true })
    fireEvent.compositionStart(box())
    fireEvent.keyDown(box(), { key: "Enter" })
    fireEvent.compositionEnd(box())
    fireEvent.keyDown(box(), { key: "Enter" })
    expect(onSubmit).not.toHaveBeenCalled()
    await act(() => new Promise((r) => setTimeout(r, 5)))
    fireEvent.keyDown(box(), { key: "Enter" })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith("hi")
  })

  it("keeps a draft per key without a store, and ignores re-renders", () => {
    const view = render(<TextField draftKey="a" />)
    type("in a")
    view.rerender(<TextField draftKey="a" title="again" />)
    expect(box().value).toBe("in a")
    view.rerender(<TextField draftKey="b" />)
    expect(box().value).toBe("")
    type("in b")
    view.rerender(<TextField draftKey="a" />)
    expect(box().value).toBe("in a")
  })

  it("starts from the initial value until there is a draft, even an empty one", () => {
    const store = createDraftStore()
    const view = render(<TextField draftKey="a" store={store} initialValue="saved" />)
    expect(box().value).toBe("saved")
    type("")
    view.unmount()
    render(<TextField draftKey="a" store={store} initialValue="saved" />)
    expect(box().value).toBe("")
  })

  it("restores text in front of what was typed since", () => {
    const ref = createRef<TextFieldHandle>()
    render(<TextField ref={ref} draftKey="a" />)
    act(() => ref.current!.restore("old"))
    expect(box().value).toBe("old")
    act(() => ref.current!.clear())
    type("new")
    act(() => ref.current!.restore("old"))
    expect(box().value).toBe("old\nnew")
  })
})

describe("draft store", () => {
  const storage = (over: Partial<Storage>) => ({ getItem: () => null, setItem() {}, removeItem() {}, ...over }) as Storage

  it("keeps working when storage is full or blocked", () => {
    const store = createDraftStore(
      storage({
        setItem: () => {
          throw new Error("quota")
        },
        getItem: () => {
          throw new Error("blocked")
        },
      }),
    )
    store.set("k", "v")
    expect(store.get("k")).toBe("v")
    expect(store.get("other")).toBeUndefined()
  })

  it("reads what an earlier store saved", () => {
    const map = new Map<string, string>()
    const shared = storage({
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    })
    createDraftStore(shared).set("k", "v")
    expect(createDraftStore(shared).get("k")).toBe("v")
    createDraftStore(shared).remove("k")
    expect(createDraftStore(shared).get("k")).toBeUndefined()
  })
})
