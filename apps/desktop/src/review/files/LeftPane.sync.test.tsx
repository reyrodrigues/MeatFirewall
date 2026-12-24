import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createRef, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CoreClient, EventName } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { useBriefs } from "../brief/useBriefs"
import { LeftPane, type LeftPaneHandle } from "./LeftPane"
import { usePrData } from "./usePrData"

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
      listeners.set(event, set.add(cb))
      const off = mock.on(event, (p) => muted.has(event) || cb(p))
      return () => (set.delete(cb), off())
    },
    setConnectionKey: mock.setConnectionKey,
  }
  const emitRaw = (event: EventName, payload: object) => listeners.get(event)?.forEach((cb) => cb(payload as never))
  const emit = (event: EventName, payload: object) => act(async () => emitRaw(event, payload))
  const count = (method: string) => calls.filter((c) => c === method).length
  return { mock, client, emit, emitRaw, count, muted }
}

function Harness({
  shortcuts,
  paneRef,
  initialPr = null,
  initialFile = null,
  onFallbackPr,
  expose,
}: {
  shortcuts?: boolean
  paneRef?: React.Ref<LeftPaneHandle>
  initialPr?: string | null
  initialFile?: string | null
  onFallbackPr?: (id: string | null) => void
  expose?: (set: (pr: string) => void) => void
}) {
  const [pr, setPr] = useState<string | null>(initialPr)
  const [file, setFile] = useState<string | null>(initialFile)
  expose?.(setPr)
  const prData = usePrData(pr, (next) => {
    setPr(next)
    onFallbackPr?.(next)
  })
  const briefs = useBriefs(prData.prId)
  const order = briefs.state?.order.length ? briefs.state.order : (prData.view?.order ?? [])
  const files = prData.view?.files ?? []
  const activeFile =
    (file && files.some((f) => f.path === file) ? file : null) ??
    (prData.view?.pr.autopilotPath && files.some((f) => f.path === prData.view!.pr.autopilotPath) ? prData.view.pr.autopilotPath : null) ??
    order[0] ??
    files[0]?.path ??
    null

  return (
    <LeftPane
      ref={paneRef}
      shortcuts={shortcuts}
      prs={prData.prs}
      prsLoading={prData.prsLoading}
      prsError={prData.prsError}
      selectedPrId={prData.prId}
      onSelectPr={setPr}
      prView={prData.view}
      prViewLoading={prData.viewLoading}
      prViewError={prData.viewError}
      briefs={briefs.state?.briefs}
      order={order}
      selectedFilePath={activeFile}
      onSelectFile={setFile}
      refreshing={prData.refreshing}
      onAddPr={async (url) => setPr(await prData.addPr(url))}
      onRefreshPr={async () => {
        await prData.refreshPr()
        await briefs.refetch()
      }}
      onClosePr={async (id) => {
        const next = await prData.closePr(id)
        if (id === prData.prId) setPr(next)
      }}
    />
  )
}

const show = (client: CoreClient, props: { shortcuts?: boolean; paneRef?: React.Ref<LeftPaneHandle> } = {}) =>
  render(
    <CoreProvider client={client}>
      <Harness {...props} />
    </CoreProvider>,
  )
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
    show(spied().client, { shortcuts: false, paneRef: ref })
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

describe("usePrData selection & fallback", () => {
  const highlighted = () => document.querySelector(".is-current[data-file-path]")?.getAttribute("data-file-path")

  it("falls back to the first PR when none is selected", async () => {
    const onFallbackPr = vi.fn()
    render(
      <CoreProvider client={spied().client}>
        <Harness onFallbackPr={onFallbackPr} />
      </CoreProvider>,
    )
    await ready()
    await settle()
    expect(onFallbackPr.mock.calls).toEqual([[MAIN]])
  })

  it("keeps a valid parent choice and replaces a path from another PR", async () => {
    const onFallbackPr = vi.fn()
    let select!: (pr: string) => void
    render(
      <CoreProvider client={spied().client}>
        <Harness initialPr={MAIN} initialFile="src/detect.ts" onFallbackPr={onFallbackPr} expose={(s) => (select = s)} />
      </CoreProvider>,
    )
    await ready()
    await settle()
    expect(onFallbackPr).not.toHaveBeenCalled()
    expect(highlighted()).toBe("src/detect.ts")
    act(() => select(WORKER))
    await settle()
    expect(onFallbackPr).not.toHaveBeenCalled()
    expect(highlighted()).not.toBe("src/detect.ts")
  })

  it("asks the list again before giving up on a PR the parent knows first", async () => {
    const { mock, client, muted } = spied()
    const onFallbackPr = vi.fn()
    let select!: (pr: string) => void
    render(
      <CoreProvider client={client}>
        <Harness onFallbackPr={onFallbackPr} expose={(s) => (select = s)} />
      </CoreProvider>,
    )
    await ready()
    await settle()
    onFallbackPr.mockClear()
    muted.add("prs.changed")
    const { prId } = await act(() => mock.call("prs.add", { url: "https://github.com/a/b/pull/1" }))
    act(() => select(prId))
    await settle()
    expect(onFallbackPr).not.toHaveBeenCalled()
  })

  it("reports the fallback when the chosen PR is really gone", async () => {
    const onFallbackPr = vi.fn()
    render(
      <CoreProvider client={spied().client}>
        <Harness initialPr="gone-1" onFallbackPr={onFallbackPr} />
      </CoreProvider>,
    )
    await ready()
    await settle()
    expect(onFallbackPr.mock.calls).toEqual([[MAIN]])
  })
})

describe("usePrData + useBriefs freshness", () => {
  it("refetches the shown PR on pr.updated and on prs.changed once per burst, and patches brief.updated without refetching briefs.get", async () => {
    const { client, emit, emitRaw, count } = spied()
    show(client)
    await ready()
    await settle()
    const before = { get: count("prs.get"), list: count("prs.list"), briefs: count("briefs.get") }
    await emit("pr.updated", { prId: WORKER })
    await settle()
    expect(count("prs.get")).toBe(before.get)
    await emit("prs.changed", {})
    await settle()
    expect([count("prs.get"), count("prs.list")]).toEqual([before.get + 1, before.list + 1])
    await act(async () => {
      emitRaw("pr.updated", { prId: MAIN })
      emitRaw("prs.changed", {})
    })
    await settle()
    expect(count("prs.get")).toBe(before.get + 2)
    expect(count("prs.list")).toBe(before.list + 2)
    // brief.updated and briefs.progress patch incrementally without refetching briefs.get.
    const briefsBefore = count("briefs.get")
    await emit("briefs.progress", { prId: MAIN, status: "running", done: 1, total: 5 })
    await settle()
    expect(count("briefs.get")).toBe(briefsBefore)
  })
})
