// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import type { CoreClient } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge/index.tsx"
import type { CoreStatus } from "../../bridge/status.ts"
import { useBriefs, useChunkBrief } from "./useBriefs.ts"

afterEach(cleanup)

function supervised() {
  let version = 1
  let status: CoreStatus = { state: "running", version: null, home: null, restarts: 0, error: null }
  const watchers = new Set<(s: CoreStatus) => void>()
  const core = {
    call: async (method: string, input: any) =>
      method === "briefs.get"
        ? { status: "done", done: version, total: version, error: null, briefs: [], order: [] }
        : { brief: { v: 2, path: "big", chunkIndex: input.chunkIndex, title: `v${version}` } },
    on: () => () => {},
    setConnectionKey: async () => {},
    peekStatus: () => status,
    watchStatus(cb: (s: CoreStatus) => void) {
      watchers.add(cb)
      cb(status)
      return () => void watchers.delete(cb)
    },
    restartCore: async () => {},
    openLogs: async () => {},
  } as unknown as CoreClient
  const restart = () =>
    act(async () => {
      version++
      for (const state of ["restarting", "running"] as const) {
        status = { ...status, state }
        for (const cb of [...watchers]) cb(status)
      }
    })
  const wrapper = ({ children }: { children: ReactNode }) => <CoreProvider client={core}>{children}</CoreProvider>
  return { restart, wrapper }
}

describe("after the core restarts", () => {
  it("asks for the briefs again", async () => {
    const s = supervised()
    const h = renderHook(() => useBriefs("A"), { wrapper: s.wrapper })
    await waitFor(() => expect(h.result.current.state?.done).toBe(1))
    await s.restart()
    await waitFor(() => expect(h.result.current.state?.done).toBe(2))
  })

  it("asks for the chunk brief again", async () => {
    const s = supervised()
    const h = renderHook(() => useChunkBrief("A", "big", 0), { wrapper: s.wrapper })
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v1"))
    await s.restart()
    await waitFor(() => expect(h.result.current.brief?.title).toBe("v2"))
  })
})
