import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { StrictMode, type ReactNode } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { CoreClient } from "@meatfirewall/shared"
import { CoreProvider, createCoreClient, openLogs, restartCore, useCoreStatus, useQuery } from "./index.tsx"
import { createTauriClient } from "./tauri.ts"

afterEach(cleanup)

const status = (state: string, extra: Record<string, unknown> = {}) => ({
  state,
  version: null,
  home: null,
  restarts: 0,
  error: null,
  ...extra,
})
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))

function tauri(first: unknown = status("running")) {
  const handlers = new Map<string, (e: { payload: unknown }) => void>()
  let answers = 0
  const invoke = vi.fn(async (cmd: string) => (cmd === "core_status" ? first : cmd === "core_call" ? { prs: [], n: ++answers } : undefined))
  const client = createTauriClient({ invoke, listen: async (event, h) => (handlers.set(event, h), () => {}) })
  const send = (payload: unknown) => act(async () => handlers.get("core://status")!({ payload }))
  const lists = () => invoke.mock.calls.filter((c) => c[0] === "core_call").length
  return { client, invoke, send, lists }
}

const wrap =
  (client: CoreClient) =>
  ({ children }: { children: ReactNode }) => (
    <StrictMode>
      <CoreProvider client={client}>{children}</CoreProvider>
    </StrictMode>
  )

describe("core status over Tauri", () => {
  test("follows core_status and core://status, and refetches queries once the core is back", async () => {
    const t = tauri()
    const { result } = renderHook(() => ({ status: useCoreStatus(), list: useQuery("prs.list", {}) }), { wrapper: wrap(t.client) })
    await tick()
    expect(result.current.status.state).toBe("running")
    const before = t.lists()

    await t.send(status("running"))
    expect(t.lists()).toBe(before)
    await t.send(status("restarting", { restarts: 1, error: { code: "internal", message: "The core stopped unexpectedly (9)" } }))
    expect(result.current.status).toMatchObject({
      state: "restarting",
      restarts: 1,
      error: { message: "The core stopped unexpectedly (9)" },
    })
    expect(t.lists()).toBe(before)
    await t.send(status("running", { restarts: 1, version: "1.0" }))
    await tick()
    expect(t.lists()).toBe(before + 1)
  })

  test("a person's restart after failure goes through starting and also refetches", async () => {
    const t = tauri(status("failed", { error: { code: "internal", message: "The core keeps crashing." } }))
    const { result } = renderHook(() => ({ status: useCoreStatus(), list: useQuery("prs.list", {}) }), { wrapper: wrap(t.client) })
    await tick()
    expect(result.current.status.state).toBe("failed")
    const before = t.lists()
    await restartCore()
    await openLogs()
    expect(t.invoke.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(["core_restart", "open_logs"]))
    await t.send(status("starting"))
    await t.send(status("running"))
    await tick()
    expect(t.lists()).toBe(before + 1)
  })

  test("the first start is not a restart, and a late core_status answer does not undo a newer event", async () => {
    let answer!: (v: unknown) => void
    const t = tauri(new Promise((r) => (answer = r)))
    const { result } = renderHook(() => ({ status: useCoreStatus(), list: useQuery("prs.list", {}) }), { wrapper: wrap(t.client) })
    await tick()
    expect(result.current.status.state).toBe("starting")
    const before = t.lists()
    await t.send(status("running"))
    await act(async () => answer(status("starting")))
    await tick()
    expect(result.current.status.state).toBe("running")
    expect(t.lists()).toBe(before)
  })
})

describe("without a supervisor", () => {
  test("a plain client is always running and the commands do nothing", async () => {
    const client: CoreClient = { call: async () => ({ prs: [] }) as never, on: () => () => {}, setConnectionKey: async () => {} }
    const { result } = renderHook(() => useCoreStatus(), { wrapper: wrap(client) })
    expect(result.current.state).toBe("running")
    await restartCore()
    await openLogs()
  })

  test("?mock=failed is stopped until restarted, then works", async () => {
    const client = createCoreClient({ search: "?mock=failed&latency=0", isTauri: false, isDev: true })
    const { result } = renderHook(() => ({ status: useCoreStatus(), list: useQuery("prs.list", {}) }), { wrapper: wrap(client) })
    await waitFor(() => expect(result.current.list.error?.message).toMatch(/keeps crashing/))
    expect(result.current.status.state).toBe("failed")
    await act(() => restartCore())
    await waitFor(() => expect(result.current.list.data?.prs.length).toBeGreaterThan(0))
    expect(result.current.status.state).toBe("running")
    expect(result.current.list.error).toBeUndefined()
  })
})
