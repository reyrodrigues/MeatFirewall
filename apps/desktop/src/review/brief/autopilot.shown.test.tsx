// @vitest-environment jsdom
import { useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { Brief, BriefStep, CoreClient, FileRow } from "@meatfirewall/shared"
import { useAutopilot, isFileReviewedForAutopilot, type ShownDiff, type UseAutopilotOptions } from "./autopilot.ts"

const F = (path: string, o: Partial<FileRow> = {}): FileRow => ({
  path,
  previousPath: null,
  status: "modified",
  additions: 20,
  deletions: 10,
  hasDiff: true,
  sessionCount: 1,
  large: false,
  pureRename: false,
  lowTouch: false,
  lowTouchReason: null,
  diffHash: "h",
  reviewed: false,
  verdict: null,
  verdictStale: false,
  progress: null,
  ...o,
})
const B = (path: string, n = 1, o: Partial<Brief> = {}): Brief => ({
  v: 2,
  path,
  lowTouch: false,
  severity: 3,
  title: "t",
  what: "w",
  why: "y",
  intent: "matches",
  concerns: [],
  sessions: [],
  diffHash: "h",
  origin: "local",
  createdAt: 1,
  steps: Array.from({ length: n }, (_, i) => ({ title: `s${i}`, note: "", rows: [[i * 5, i * 5 + 4]] as [number, number][] })),
  ...o,
})
const shownAt = (path: string, o: Partial<ShownDiff> = {}): ShownDiff => ({ path, diffHash: "h", ready: true, ...o })

function fakeCore(delay?: (method: string, input: any) => Promise<unknown> | undefined) {
  const calls: Array<[string, any]> = []
  const core = {
    call: (m: string, i: any) => {
      const run = () => {
        calls.push([m, i])
        return Promise.resolve({})
      }
      const d = delay?.(m, i)
      return d ? d.then(run) : run()
    },
    on: () => () => {},
    setConnectionKey: async () => {},
  } as unknown as CoreClient
  const marks = () => calls.filter((c) => c[0] === "files.setReviewed").map((c) => c[1].path)
  const chunkMarks = () => calls.filter((c) => c[0] === "files.focus" && c[1].markReviewed !== undefined).map((c) => c[1].markReviewed)
  return { core, calls, marks, chunkMarks }
}

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

type Props = Partial<UseAutopilotOptions>
function setup(core: CoreClient, initial: Props) {
  const base: UseAutopilotOptions = {
    core,
    prId: "p",
    files: [F("a"), F("b")],
    order: [],
    briefsStatus: "done",
    currentBrief: B("a"),
    shown: shownAt("a"),
  }
  const h = renderHook((p: Props) => useAutopilot({ ...base, ...p }), { initialProps: initial })
  let props = initial
  return {
    ...h,
    set: (next: Props) => {
      props = { ...props, ...next }
      h.rerender(props)
    },
    play: () => act(() => h.result.current.play()),
  }
}

/** A host whose diff pane shows whatever autopilot selects, with a matching brief. */
function useHost(opts: Omit<UseAutopilotOptions, "shown" | "currentBrief" | "activePath" | "activeChunkIndex">, stepsPer: number) {
  const [view, setView] = useState<{ path: string; chunk?: number }>({
    path: opts.files[0]!.path,
    chunk: opts.files[0]!.large ? 0 : undefined,
  })
  const file = opts.files.find((f) => f.path === view.path)!
  const chunk = file.large ? (view.chunk ?? 0) : undefined
  return useAutopilot({
    ...opts,
    shown: { path: file.path, chunkIndex: chunk, diffHash: file.diffHash, ready: true },
    currentBrief: B(file.path, stepsPer, { chunkIndex: chunk }),
    onSelectFile: (path) => setView({ path }),
    onSelectChunk: (path, c) => setView({ path, chunk: c }),
  })
}

let hidden = false
const setHidden = (v: boolean) =>
  act(() => {
    hidden = v
    document.dispatchEvent(new Event("visibilitychange"))
  })

beforeEach(() => {
  vi.useFakeTimers()
  hidden = false
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") })
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("autopilot only reviews what is on screen", () => {
  it.each([
    ["no shown input", undefined],
    ["another file", shownAt("bun.lock")],
    ["another diff", shownAt("a", { diffHash: "old" })],
    ["a loading diff", shownAt("a", { ready: false })],
  ])("waits and marks nothing for %s", async (_name, shown) => {
    const { core, marks } = fakeCore()
    const h = setup(core, { shown: shown })
    h.play()
    await tick(400_000)
    expect(marks()).toEqual([])
    expect(h.result.current.state.status).toBe("waiting")
    expect(h.result.current.state.pausedBy).toContain("waiting-diff")
  })

  it("waits for the right chunk", async () => {
    const { core, chunkMarks } = fakeCore()
    const files = [F("big", { large: true, additions: 1500, progress: { current: 1, reviewed: [], total: 3 } })]
    const h = setup(core, { files, currentBrief: B("big", 1, { chunkIndex: 1 }), shown: shownAt("big", { chunkIndex: 0 }) })
    h.play()
    await tick(900_000)
    expect(chunkMarks()).toEqual([])
    expect(h.result.current.state.status).toBe("waiting")
  })

  it("pauses while the document is hidden", async () => {
    const { core, marks } = fakeCore()
    const h = setup(core, {})
    h.play()
    await tick(1000)
    setHidden(true)
    expect(h.result.current.state.status).toBe("paused")
    expect(h.result.current.state.pausedBy).toContain("hidden")
    await tick(120_000)
    expect(marks()).toEqual([])
    setHidden(false)
    expect(h.result.current.state.status).toBe("playing")
    expect(h.result.current.state.stepElapsedMs).toBe(1000)
  })

  it("follows the person to the file they open", async () => {
    const { core, marks } = fakeCore()
    const h = setup(core, { files: [F("a"), F("b"), F("c")] })
    h.play()
    await tick(1000)
    h.set({ shown: shownAt("c"), currentBrief: B("c") })
    expect(h.result.current.state.currentPath).toBe("c")
    expect(h.result.current.state.stepElapsedMs).toBe(0)
    await tick(30_000)
    expect(marks()).toEqual(["c"])
  })

  it("never enters a low-touch file the person opens, and play brings its own file back", async () => {
    const { core, marks } = fakeCore()
    const onSelectFile = vi.fn()
    const h = setup(core, { files: [F("a"), F("bun.lock", { lowTouch: true })], onSelectFile })
    h.play()
    h.set({ shown: shownAt("bun.lock") })
    await tick(60_000)
    expect(h.result.current.state.currentPath).toBe("a")
    expect(marks()).toEqual([])
    act(() => h.result.current.pause())
    h.play()
    expect(onSelectFile).toHaveBeenLastCalledWith("a")
  })

  it("treats a brief written for another diff or file as pending", async () => {
    const { core, marks } = fakeCore()
    const h = setup(core, {
      files: [F("a", { diffHash: "NEW" }), F("b")],
      shown: shownAt("a", { diffHash: "NEW" }),
      briefsStatus: "running",
    })
    h.play()
    await tick(60_000)
    expect(h.result.current.state.status).toBe("waiting")
    h.set({ currentBrief: B("b", 1, { diffHash: "NEW" }) })
    await tick(60_000)
    expect(marks()).toEqual([])
    h.set({ currentBrief: B("a", 1, { diffHash: "NEW" }) })
    await tick(30_000)
    expect(marks()).toEqual(["a"])
  })

  it("never visits or marks a file without a diff", async () => {
    const { core, marks } = fakeCore()
    const h = setup(core, { files: [F("huge", { hasDiff: false }), F("a")], order: ["huge", "a"] })
    expect(h.result.current.state.currentPath).toBe("a")
    h.play()
    await tick(31_000)
    expect(marks()).toEqual(["a"])
    expect(h.result.current.state.status).toBe("idle")
  })

  it("marks a large file only once every chunk has been visited", async () => {
    const { core, marks, chunkMarks } = fakeCore()
    const files = [F("big", { large: true, additions: 1500, progress: { current: 0, reviewed: [], total: 3 } })]
    const h = renderHook(() => useHost({ core, prId: "p", files, order: [], briefsStatus: "done" }, 1))
    act(() => {
      h.result.current.selectFile("big", 2)
      h.result.current.play()
    })
    await tick(h.result.current.state.stepDurationMs)
    expect(marks()).toEqual([])
    expect(h.result.current.state.currentChunkIndex).toBe(0)
    await tick(h.result.current.state.stepDurationMs)
    await tick(h.result.current.state.stepDurationMs)
    expect(chunkMarks()).toEqual([2, 0, 1])
    expect(marks()).toEqual(["big"])
  })

  it("goes back to steps that were jumped over before marking a file", async () => {
    const { core, marks } = fakeCore()
    const files = [F("a")]
    const h = renderHook(() => useHost({ core, prId: "p", files, order: [], briefsStatus: "done" }, 3))
    act(() => {
      h.result.current.selectStep(2)
      h.result.current.play()
    })
    await tick(h.result.current.state.stepDurationMs)
    expect(marks()).toEqual([])
    expect(h.result.current.state.stepIndex).toBe(0)
  })

  it("does not mark a chunk skipped with Next", async () => {
    const { core, chunkMarks } = fakeCore()
    const files = [F("big", { large: true, additions: 1500, progress: { current: 0, reviewed: [], total: 3 } })]
    const h = renderHook(() => useHost({ core, prId: "p", files, order: [], briefsStatus: "done" }, 2))
    act(() => h.result.current.nextStep())
    await tick(0)
    act(() => h.result.current.nextStep())
    await tick(0)
    // Both steps of chunk 0 were on screen; chunk 1 is left after its first step.
    act(() => h.result.current.selectFile("big", 2))
    await tick(0)
    expect(chunkMarks()).toEqual([0])
  })

  it("counts elapsed time and does not jump after sleep", async () => {
    const { core, marks } = fakeCore()
    const h = setup(core, {})
    h.play()
    await tick(1000)
    vi.setSystemTime(Date.now() + 3_600_000)
    await tick(250)
    expect(marks()).toEqual([])
    expect(h.result.current.state.stepElapsedMs).toBeLessThanOrEqual(1250)
    // A late timer still counts the time that really passed.
    vi.setSystemTime(Date.now() + 1000)
    await tick(250)
    expect(h.result.current.state.stepElapsedMs).toBeGreaterThanOrEqual(2250)
  })

  it("announces the first step", async () => {
    const { core } = fakeCore()
    const onSelectStep = vi.fn((_i: number, _s: BriefStep) => {})
    const h = setup(core, { currentBrief: B("a", 2), onSelectStep })
    h.play()
    expect(onSelectStep.mock.calls.map((c) => c[0])).toEqual([0])
  })

  it("starts clean and stopped on another PR, even through an empty list", async () => {
    const { core, marks } = fakeCore()
    const h = setup(core, {})
    h.play()
    await tick(31_000)
    expect(marks()).toEqual(["a"])
    h.set({ prId: "q", files: [] })
    h.set({ files: [F("a"), F("b")], currentBrief: B("a"), shown: shownAt("a") })
    expect(h.result.current.state.status).toBe("paused")
    expect(h.result.current.state.currentPath).toBe("a")
    await tick(60_000)
    expect(marks()).toEqual(["a"])
    h.play()
    await tick(31_000)
    // "a" is unreviewed in this PR: it is marked again, not remembered from the last one.
    expect(marks()).toEqual(["a", "a"])
  })

  it("goes on without steps when the chunk brief failed", async () => {
    const { core, chunkMarks } = fakeCore()
    const files = [F("big", { large: true, additions: 1500, progress: { current: 1, reviewed: [], total: 3 } })]
    const h = setup(core, { files, currentBrief: null, chunkBriefError: "401", shown: shownAt("big", { chunkIndex: 1 }) })
    h.play()
    expect(h.result.current.state.status).toBe("playing")
    await tick(h.result.current.state.stepDurationMs)
    expect(chunkMarks()).toEqual([1])
  })

  it("can play again when new files appear after finishing", async () => {
    const { core } = fakeCore()
    const onSelectFile = vi.fn()
    const h = setup(core, { files: [F("a")], onSelectFile })
    h.play()
    await tick(31_000)
    expect(h.result.current.state.status).toBe("idle")
    h.set({ files: [F("a", { reviewed: true }), F("b")] })
    expect(h.result.current.state.status).toBe("paused")
    h.play()
    expect(h.result.current.state.currentPath).toBe("b")
    expect(onSelectFile).toHaveBeenLastCalledWith("b")
  })

  it("goes on to the next file when every file was reviewed already, and stops after the last", async () => {
    const { core } = fakeCore()
    const onFinished = vi.fn()
    const files = [F("a", { reviewed: true }), F("b", { reviewed: true })]
    const h = renderHook(() => useHost({ core, prId: "p", files, order: [], briefsStatus: "done", onFinished }, 1))
    act(() => h.result.current.play())
    await tick(31_000)
    expect(h.result.current.state.currentPath).toBe("b")
    expect(h.result.current.state.running).toBe(true)
    await tick(31_000)
    expect(h.result.current.state.running).toBe(false)
    expect(onFinished).toHaveBeenCalledExactlyOnceWith("b")
  })

  it("does not count a file with a stale verdict as done", () => {
    const stale = { verdict: "approved" as const, at: 1, diffHash: "old" }
    expect(isFileReviewedForAutopilot(F("a", { reviewed: true, verdictStale: true, verdict: stale }))).toBe(false)
  })

  it("saves the next file as the resume point, even when marking is slow", async () => {
    const { core, calls } = fakeCore((m) => (m === "files.setReviewed" ? new Promise((r) => setTimeout(r, 500)) : undefined))
    const h = setup(core, {})
    h.play()
    await tick(32_000)
    const order = calls.map((c) => `${c[0]}:${c[1].path}`)
    expect(order).toEqual(["files.setReviewed:a", "files.focus:b"])
  })
})
