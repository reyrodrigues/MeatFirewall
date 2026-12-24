// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { AppError, type Brief, type CoreClient } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge/index.tsx"
import { createMockCore } from "../../bridge/mock/index.ts"
import { BriefPane } from "./BriefPane.tsx"
import { useBriefs, useChunkBrief } from "./useBriefs.ts"

afterEach(cleanup)

const B = (path: string, o: Partial<Brief> = {}): Brief => ({
  v: 2,
  path,
  lowTouch: false,
  severity: 3,
  title: `brief of ${path}`,
  what: "w",
  why: "y",
  intent: "matches",
  concerns: [],
  steps: [],
  sessions: [],
  diffHash: "h",
  origin: "local",
  createdAt: 1,
  ...o,
})
const state = (o: object = {}) => ({ status: "idle", done: 0, total: 2, error: null, briefs: [], order: [], ...o })
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20))
  })

function scripted(answer: (method: string, input: any) => unknown) {
  const listeners = new Map<string, Set<(p: any) => void>>()
  const calls: Array<[string, any]> = []
  const core = {
    call: async (m: string, i: any) => {
      calls.push([m, i])
      return answer(m, i)
    },
    on: (e: string, cb: (p: any) => void) => {
      const set = listeners.get(e) ?? new Set()
      listeners.set(e, set.add(cb))
      return () => void set.delete(cb)
    },
    setConnectionKey: async () => {},
  } as unknown as CoreClient
  const emit = (e: string, p: unknown) =>
    act(() => {
      for (const cb of listeners.get(e) ?? []) cb(p)
    })
  return { core, calls, emit }
}
function BriefHarness({ prId, path }: { prId: string; path: string }) {
  const { state, briefsByPath, loading, error, loadError, startBriefs, rebrief, refetch } = useBriefs(prId)
  const generate = () => void startBriefs()
  return (
    <BriefPane
      key={prId}
      brief={briefsByPath.get(path) ?? null}
      loading={loading && !state}
      briefsStatus={state?.status ?? "idle"}
      progress={state ? { done: state.done, total: state.total } : undefined}
      briefsError={error?.message ?? state?.error ?? null}
      onRebrief={() => void rebrief()}
      onGenerate={generate}
      onRetry={loadError ? () => void refetch() : generate}
    />
  )
}

const wrap =
  (core: CoreClient) =>
  ({ children }: { children: ReactNode }) => <CoreProvider client={core}>{children}</CoreProvider>
const pane = (core: CoreClient, prId: string, path = "a.ts") => (
  <CoreProvider client={core}>
    <BriefHarness prId={prId} path={path} />
  </CoreProvider>
)

describe("briefs belong to one PR and one diff", () => {
  it("never shows the previous PR's brief while the next one loads or after it fails", async () => {
    let fail = false
    const { core } = scripted((m, i) => {
      if (m !== "briefs.get") return {}
      if (i.prId === "A") return state({ briefs: [B("a.ts")] })
      if (fail) throw new AppError("offline", "Can't reach GitHub")
      return new Promise(() => {})
    })
    const view = render(pane(core, "A"))
    await screen.findByText("brief of a.ts")
    view.rerender(pane(core, "B"))
    await settle()
    expect(screen.queryByText("brief of a.ts")).toBeNull()

    view.rerender(pane(core, "A"))
    await screen.findByText("brief of a.ts")
    fail = true
    view.rerender(pane(core, "B"))
    expect(await screen.findByText("Can't reach GitHub")).toBeTruthy()
    expect(screen.queryByText("brief of a.ts")).toBeNull()
  })

  it("shows why briefs.get failed, and Retry asks again without briefing", async () => {
    let fail = true
    const { core, calls } = scripted((m) => {
      if (m !== "briefs.get") return {}
      if (fail) throw new AppError("offline", "Can't reach GitHub")
      return state({ briefs: [B("a.ts")] })
    })
    render(pane(core, "A"))
    await screen.findByText("Can't reach GitHub")
    fail = false
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await screen.findByText("brief of a.ts")
    expect(calls.some((c) => c[0] === "briefs.start")).toBe(false)
  })

  it("shows the real error when briefing fails without a failed brief", async () => {
    let error: string | null = null
    const { core, emit } = scripted((m) =>
      m === "briefs.get" ? state({ status: error ? "error" : "idle", error }) : { started: true, remoteContext: null },
    )
    render(pane(core, "A"))
    await screen.findByText("No brief yet")
    error = "The host rejected the key (401)"
    emit("briefs.progress", { prId: "A", status: "running", done: 0, total: 2 })
    emit("briefs.progress", { prId: "A", status: "error", done: 0, total: 2 })
    expect(await screen.findByText(error)).toBeTruthy()
  })

  it("Generate brief and Retry never force", async () => {
    let error: string | null = null
    const { core, calls, emit } = scripted((m) =>
      m === "briefs.get" ? state({ status: error ? "error" : "idle", error }) : { started: true, remoteContext: null },
    )
    render(pane(core, "A"))
    fireEvent.click(await screen.findByRole("button", { name: "Generate brief" }))
    error = "boom"
    emit("briefs.progress", { prId: "A", status: "error", done: 0, total: 2 })
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }))
    await settle()
    const starts = calls.filter((c) => c[0] === "briefs.start")
    expect(starts).toHaveLength(2)
    expect(starts.every((c) => !c[1].force)).toBe(true)
  })

  it("Re-brief all says what it costs and runs only when confirmed", async () => {
    const onRebrief = vi.fn()
    render(<BriefPane brief={B("a.ts")} briefsStatus="done" progress={{ done: 9, total: 9 }} onRebrief={onRebrief} />)
    fireEvent.click(screen.getByRole("button", { name: "Re-brief every file" }))
    expect(onRebrief).not.toHaveBeenCalled()
    expect(screen.getByRole("group", { name: "Confirm re-brief" }).textContent).toMatch(/all 9 files.*pay.*author/s)
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("group", { name: "Confirm re-brief" })).toBeNull()
    expect(onRebrief).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Re-brief every file" }))
    fireEvent.click(screen.getByRole("button", { name: "Re-brief all files" }))
    expect(onRebrief).toHaveBeenCalledTimes(1)
  })

  const chunkCore = () => {
    let version = 1
    const server = scripted((m, i) => (m === "briefs.chunk" ? { brief: B("big", { chunkIndex: i.chunkIndex, title: `v${version}` }) } : {}))
    return {
      ...server,
      bump: () => {
        version++
      },
      asked: () => server.calls.filter((c) => c[0] === "briefs.chunk").length,
    }
  }

  it.each([
    ["pr.updated", { prId: "A" }],
    ["briefs.progress", { prId: "A", status: "running", done: 0, total: 2 }],
  ])("drops cached chunk briefs on %s", async (event, payload) => {
    const s = chunkCore()
    const h = renderHook((i: number) => useChunkBrief("A", "big", i), { wrapper: wrap(s.core), initialProps: 0 })
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v1"))
    h.rerender(1)
    await waitFor(() => expect(h.result.current.brief?.chunkIndex).toBe(1))
    s.bump()
    s.emit(event, payload)
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v2"))
    h.rerender(0)
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v2"))
  })

  it("drops a chunk brief at once when the file's diffHash changes", async () => {
    const s = chunkCore()
    const h = renderHook((hash: string) => useChunkBrief("A", "big", 0, hash), { wrapper: wrap(s.core), initialProps: "h1" })
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v1"))
    s.bump()
    h.rerender("h2")
    expect(h.result.current.brief).toBeNull()
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v2"))
  })

  it("never returns another chunk's brief, not even for one render", async () => {
    const core = createMockCore({ latencyMs: 0, scenario: "large" })
    const seen: Array<[number, number | undefined]> = []
    const h = renderHook(
      (i: number) => {
        const r = useChunkBrief("acme-meatfirewall-1", "src/chunks.ts", i)
        seen.push([i, r.brief?.chunkIndex])
        return r
      },
      { wrapper: wrap(core), initialProps: 0 },
    )
    await waitFor(() => expect(h.result.current.brief).toBeTruthy())
    h.rerender(5)
    await waitFor(() => expect(h.result.current.brief?.chunkIndex).toBe(5))
    expect(seen.filter(([want, got]) => got !== undefined && got !== want)).toEqual([])
  })
})
