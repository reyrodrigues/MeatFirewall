import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createRef, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CoreClient, EventName } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { LeftPane, type LeftPaneHandle, type LeftPaneProps } from "./LeftPane"

afterEach(cleanup)

const MAIN = "acme-meatfirewall-1"
const WORKER = "acme-worker-412"
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)))

/** The mock, with its calls counted and events that can be sent by hand. */
function spied() {
  const mock = createMockCore({ latencyMs: 0 })
  const calls: string[] = []
  const listeners = new Map<EventName, Set<(p: never) => void>>()
  const muted = new Set<EventName>()
  const client: CoreClient = {
    call: (method, input) => (calls.push(method), mock.call(method, input)),
    on: (event, cb) => {
      const set = listeners.get(event) ?? new Set()
      listeners.set(event, set.add(cb as (p: never) => void))
      const off = mock.on(event, (p) => muted.has(event) || cb(p))
      return () => (set.delete(cb as (p: never) => void), off())
    },
    setConnectionKey: mock.setConnectionKey,
  }
  const emit = (event: EventName, payload: object) => act(async () => listeners.get(event)?.forEach((cb) => cb(payload as never)))
  const count = (method: string) => calls.filter((c) => c === method).length
  return { mock, client, emit, count, muted }
}

const show = (client: CoreClient, props: LeftPaneProps & { ref?: React.Ref<LeftPaneHandle> } = {}) =>
  render(<CoreProvider client={client}><LeftPane {...props} /></CoreProvider>)
const ready = () => screen.findByRole("listbox", { name: "Pull request files" })
const filter = () => screen.getByRole("searchbox", { name: "Filter files" })

describe("LeftPane shortcuts", () => {
  it("leaves the Ctrl text keys alone", async () => {
    show(spied().client)
    await ready()
    const other = document.body.appendChild(document.createElement("textarea"))
    other.focus()
    for (const key of ["n", "f"]) expect(fireEvent.keyDown(other, { key, ctrlKey: true })).toBe(true)
    await settle()
    expect(document.activeElement).toBe(other)
    expect(screen.queryByLabelText("Pull request URL")).toBeNull()
    fireEvent.keyDown(other, { key: "f", metaKey: true })
    expect(document.activeElement).toBe(filter())
    other.remove()
  })

  it("can leave the keys to native menus, which call the same actions", async () => {
    const ref = createRef<LeftPaneHandle>()
    show(spied().client, { shortcuts: false, ref })
    await ready()
    fireEvent.keyDown(window, { key: "f", metaKey: true })
    fireEvent.keyDown(window, { key: "n", metaKey: true })
    await settle()
    expect(document.activeElement).toBe(document.body)
    act(() => ref.current!.focusFilter())
    expect(document.activeElement).toBe(filter())
    act(() => ref.current!.openAddPr())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Pull request URL")))
    act(() => ref.current!.focusFilter())
    act(() => ref.current!.openAddPr())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Pull request URL")))
  })
})

describe("LeftPane selection", () => {
  function Parent({ spy, initialPr = null, initialFile = null, expose }: {
    spy: { pr: (id: string | null) => void; file: (p: string) => void }
    initialPr?: string | null
    initialFile?: string | null
    expose?: (set: (pr: string) => void) => void
  }) {
    const [pr, setPr] = useState(initialPr)
    const [file, setFile] = useState(initialFile)
    expose?.(setPr)
    return (
      <LeftPane
        selectedPrId={pr}
        onSelectPr={(id) => (spy.pr(id), setPr(id))}
        selectedFilePath={file}
        onSelectFile={(p) => (spy.file(p), setFile(p))}
      />
    )
  }
  const spies = () => ({ pr: vi.fn(), file: vi.fn() })
  const highlighted = () => document.querySelector(".is-current[data-file-path]")?.getAttribute("data-file-path")

  it("tells the parent which PR and file it fell back to", async () => {
    const spy = spies()
    render(<CoreProvider client={spied().client}><Parent spy={spy} /></CoreProvider>)
    await ready()
    await settle()
    expect(spy.pr.mock.calls).toEqual([[MAIN]])
    expect(spy.file.mock.calls).toEqual([[highlighted()]])
  })

  it("says nothing when the parent's choice is good, and replaces a path from another PR", async () => {
    const spy = spies()
    let select!: (pr: string) => void
    render(<CoreProvider client={spied().client}><Parent spy={spy} initialPr={MAIN} initialFile="src/detect.ts" expose={(s) => (select = s)} /></CoreProvider>)
    await ready()
    await settle()
    expect(spy.pr).not.toHaveBeenCalled()
    expect(spy.file).not.toHaveBeenCalled()
    act(() => select(WORKER))
    await settle()
    expect(spy.pr).not.toHaveBeenCalled()
    expect(spy.file.mock.calls).toEqual([[highlighted()]])
    expect(highlighted()).not.toBe("src/detect.ts")
  })

  it("asks the list again before giving up on a PR the parent knows first", async () => {
    const { mock, client, muted } = spied()
    const spy = spies()
    let select!: (pr: string) => void
    render(<CoreProvider client={client}><Parent spy={spy} expose={(s) => (select = s)} /></CoreProvider>)
    await ready()
    await settle()
    spy.pr.mockClear()
    muted.add("prs.changed")
    const { prId } = await act(() => mock.call("prs.add", { url: "https://github.com/a/b/pull/1" }))
    act(() => select(prId))
    await settle()
    expect(spy.pr).not.toHaveBeenCalled()
  })

  it("reports the fallback when the chosen PR is really gone", async () => {
    const spy = spies()
    render(<CoreProvider client={spied().client}><Parent spy={spy} initialPr="gone-1" /></CoreProvider>)
    await ready()
    await settle()
    expect(spy.pr.mock.calls).toEqual([[MAIN]])
  })
})

describe("LeftPane freshness", () => {
  it("refetches the shown PR on pr.updated and on prs.changed, once per burst, and does not loop", async () => {
    const { client, emit, count } = spied()
    show(client)
    await ready()
    await settle()
    const before = { get: count("prs.get"), list: count("prs.list"), briefs: count("briefs.get") }
    await emit("pr.updated", { prId: WORKER })
    await settle()
    expect(count("prs.get")).toBe(before.get)
    await emit("prs.changed", {})
    await settle()
    expect([count("prs.get"), count("prs.list"), count("briefs.get")]).toEqual([before.get + 1, before.list + 1, before.briefs + 1])
    await act(async () => {
      void emit("pr.updated", { prId: MAIN })
      void emit("prs.changed", {})
    })
    await settle()
    expect(count("prs.get")).toBe(before.get + 2)
    expect(count("prs.list")).toBe(before.list + 2)
  })
})
