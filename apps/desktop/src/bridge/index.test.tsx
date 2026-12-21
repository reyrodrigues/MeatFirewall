import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react"
import { StrictMode, type ReactNode } from "react"
import { afterEach, describe, expect, test } from "vitest"
import { AppError, type CoreClient } from "@meatfirewall/shared"
import { chooseBridge, CoreProvider, useCore, useEvent, useQuery } from "./index.tsx"

afterEach(cleanup)

/** A client whose answers are released by hand. */
function fake() {
  const pending: { input: unknown; resolve(v: unknown): void; reject(e: unknown): void }[] = []
  const listeners = new Set<(p: never) => void>()
  const client: CoreClient = {
    call: (_method, input) => new Promise((resolve, reject) => void pending.push({ input, resolve: resolve as (v: unknown) => void, reject })),
    on: (_event, cb) => {
      listeners.add(cb as (p: never) => void)
      return () => void listeners.delete(cb as (p: never) => void)
    },
    setConnectionKey: async () => {},
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StrictMode>
      <CoreProvider client={client}>{children}</CoreProvider>
    </StrictMode>
  )
  return { client, pending, listeners, wrapper }
}

describe("chooseBridge", () => {
  test("never picks the mock silently in a packaged app", () => {
    expect(chooseBridge({ search: "", isTauri: true, isDev: false })).toBe("tauri")
    expect(chooseBridge({ search: "", isTauri: true, isDev: true })).toBe("tauri")
    expect(chooseBridge({ search: "", isTauri: false, isDev: true })).toBe("mock")
    expect(chooseBridge({ search: "?mock=self", isTauri: true, isDev: false })).toBe("mock")
    expect(() => chooseBridge({ search: "", isTauri: false, isDev: false })).toThrow()
  })
})

describe("useQuery", () => {
  test("ignores an older answer that arrives late, and does not show the previous input's data", async () => {
    const { pending, wrapper } = fake()
    const { result, rerender } = renderHook(({ prId }) => useQuery("prs.get", { prId }), { wrapper, initialProps: { prId: "a" } })
    await act(async () => pending.at(-1)!.resolve("answer a"))
    expect(result.current).toMatchObject({ data: "answer a", loading: false })

    rerender({ prId: "b" })
    expect(result.current).toMatchObject({ data: undefined, loading: true })
    const b = pending.at(-1)!
    rerender({ prId: "c" })
    await act(async () => pending.at(-1)!.resolve("answer c"))
    await act(async () => b.resolve("answer b"))
    expect(result.current).toMatchObject({ data: "answer c", loading: false })
  })

  test("refetch keeps the data while loading, and errors become AppError", async () => {
    const { pending, wrapper } = fake()
    const { result } = renderHook(() => useQuery("prs.list", {}), { wrapper })
    await act(async () => pending.at(-1)!.resolve("first"))
    act(() => void result.current.refetch())
    expect(result.current).toMatchObject({ data: "first", loading: true })
    await act(async () => pending.at(-1)!.reject(new Error("boom")))
    expect(result.current.error).toBeInstanceOf(AppError)
    expect(result.current).toMatchObject({ data: "first", loading: false })
  })

  test("a refetch captured before the input changed asks for the current input", async () => {
    const { pending, wrapper } = fake()
    const { result, rerender } = renderHook(({ prId }) => useQuery("prs.get", { prId }), { wrapper, initialProps: { prId: "a" } })
    const old = result.current.refetch
    rerender({ prId: "b" })
    act(() => void old())
    expect(pending.at(-1)!.input).toEqual({ prId: "b" })
    await act(async () => pending.at(-1)!.resolve("answer b"))
    expect(result.current).toMatchObject({ data: "answer b", loading: false })
  })

  test("enabled: false asks nothing", async () => {
    const { pending, wrapper } = fake()
    const { result } = renderHook(() => useQuery("prs.list", {}, { enabled: false }), { wrapper })
    expect(result.current).toMatchObject({ data: undefined, loading: false })
    expect(pending).toHaveLength(0)
  })
})

test("useEvent keeps one subscription, uses the latest callback and cleans up", () => {
  const { listeners, wrapper } = fake()
  const got: string[] = []
  const { rerender, unmount } = renderHook(({ tag }) => useEvent("pr.updated", (p) => got.push(`${tag}:${p.prId}`)), { wrapper, initialProps: { tag: "one" } })
  rerender({ tag: "two" })
  expect(listeners.size).toBe(1)
  for (const cb of listeners) cb({ prId: "x" } as never)
  expect(got).toEqual(["two:x"])
  unmount()
  expect(listeners.size).toBe(0)
})

test("useCore outside a provider explains itself", () => {
  const Probe = () => (useCore(), null)
  expect(() => render(<Probe />)).toThrow(/CoreProvider/)
})
