import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { CHECK_EVERY_MS, FIRST_CHECK_MS, useUpdates, type UpdateSource } from "./updates.ts"

const now = { supported: true, current: "0.1.0", ready: null }
const source = (over: Partial<UpdateSource> = {}): UpdateSource => ({
  status: vi.fn(async () => now),
  check: vi.fn(async () => ({ ...now, ready: "0.2.0" })),
  install: vi.fn(async () => {}),
  ...over,
})
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))

describe("updates", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  test("a newer version is fetched by itself, but never installed by itself", async () => {
    const s = source()
    const { result } = renderHook(() => useUpdates(s, true))
    await settle()
    expect(s.check).not.toHaveBeenCalled()
    await settle(FIRST_CHECK_MS)
    expect(result.current.ready).toBe("0.2.0")
    await settle(CHECK_EVERY_MS)
    expect(s.check).toHaveBeenCalledTimes(2)
    expect(s.install).not.toHaveBeenCalled()
  })

  test.each([
    ["switched off", true, false],
    ["while the settings load", true, undefined],
    ["in a build that is not a release", false, true],
  ])("nothing is asked for %s", async (_, supported, auto) => {
    const s = source({ status: async () => ({ ...now, supported }) })
    renderHook(() => useUpdates(s, auto))
    await settle(CHECK_EVERY_MS * 2)
    expect(s.check).not.toHaveBeenCalled()
  })

  test("a failed check in the background is silent; one that was asked for says why", async () => {
    const s = source({
      check: vi.fn(async () => {
        throw new Error("offline")
      }),
    })
    const { result } = renderHook(() => useUpdates(s, true))
    await settle()
    await settle(FIRST_CHECK_MS)
    expect(result.current).toMatchObject({ ready: null, error: null })
    await expect(result.current.check()).rejects.toThrow("offline")
  })

  test("a failed install says so and can be tried again; two clicks install once", async () => {
    const install = vi.fn<UpdateSource["install"]>().mockRejectedValueOnce(new Error("no room"))
    const { result } = renderHook(() => useUpdates(source({ install }), true))
    await settle()
    await act(() => result.current.install())
    expect(result.current).toMatchObject({ error: "no room", installing: false })
    await act(async () => void (await Promise.all([result.current.install(), result.current.install()])))
    expect(install).toHaveBeenCalledTimes(2)
    expect(result.current).toMatchObject({ error: null, installing: true })
  })
})
