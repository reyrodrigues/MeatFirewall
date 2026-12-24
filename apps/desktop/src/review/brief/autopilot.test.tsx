// @vitest-environment jsdom
import { StrictMode, useEffect, useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import type { Brief, DiffChunk, FileRow } from "@meatfirewall/shared"
import { createMockCore } from "../../bridge/mock/index.ts"
import { AutopilotBar } from "./AutopilotBar.tsx"
import { getReviewableFiles, useAutopilot, type AutopilotExternalPauses, type ShownDiff } from "./autopilot.ts"

function makeFile(overrides: Partial<FileRow> & { path: string }): FileRow {
  return {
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
    diffHash: "hash-" + overrides.path,
    reviewed: false,
    verdict: null,
    verdictStale: false,
    progress: null,
    ...overrides,
  }
}

const shownAt = (path: string, chunkIndex?: number) => ({ path, chunkIndex, diffHash: "hash-" + path, ready: true })

/** Stands in for a diff pane that shows whatever autopilot is on. */
function useShownAutopilot(options: Parameters<typeof useAutopilot>[0]) {
  const [shown, setShown] = useState<ShownDiff>()
  const result = useAutopilot({ ...options, shown })
  const { currentPath, currentChunkIndex } = result.state
  const diffHash = options.files.find((f) => f.path === currentPath)?.diffHash
  useEffect(() => {
    if (currentPath && diffHash) setShown({ path: currentPath, chunkIndex: currentChunkIndex, diffHash, ready: true })
  }, [currentPath, currentChunkIndex, diffHash])
  return result
}

function makeBrief(path: string, steps: Brief["steps"], extra: Partial<Brief> = {}): Brief {
  return {
    v: 2,
    path,
    lowTouch: false,
    severity: 3,
    title: `Title for ${path}`,
    what: "Changed lines",
    why: "Needed for feature",
    intent: "matches",
    concerns: [],
    steps,
    sessions: ["ses-1"],
    diffHash: "hash-" + path,
    origin: "local",
    createdAt: 1_700_000_000_000,
    ...extra,
  }
}

describe("useAutopilot state machine (§5.2, §6 #14)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("filters out low-touch and pure-rename files from reviewable order", () => {
    const files = [
      makeFile({ path: "a.ts" }),
      makeFile({ path: "lock.json", lowTouch: true, lowTouchReason: "lockfile" }),
      makeFile({ path: "moved.ts", pureRename: true, additions: 0, deletions: 0 }),
      makeFile({ path: "b.ts" }),
    ]
    const reviewable = getReviewableFiles(files, ["a.ts", "lock.json", "moved.ts", "b.ts"])
    expect(reviewable.map((f) => f.path)).toEqual(["a.ts", "b.ts"])
  })

  it("marks finished files reviewed, skips reviewed/verdict files, wraps to earlier unreviewed, and stops when all reviewed", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const callSpy = vi.spyOn(core, "call")
    const files = [
      makeFile({ path: "scripts/simulate-hook.mjs", additions: 20, deletions: 10 }), // unreviewed (earlier)
      makeFile({ path: "src/detect.ts", additions: 20, deletions: 10 }), // start here (30s)
      makeFile({ path: "src/context.ts", reviewed: true }), // already reviewed -> skip
      makeFile({
        path: "src/prereview.ts",
        verdict: { verdict: "approved", at: 1, diffHash: "hash-src/prereview.ts" },
        verdictStale: false,
      }), // fresh verdict -> skip
      makeFile({ path: "src/reviewer.ts", additions: 20, deletions: 10 }), // unreviewed (after)
      makeFile({ path: "bun.lock", lowTouch: true, lowTouchReason: "lockfile" }),
    ]
    const order = files.map((f) => f.path)
    const briefs = new Map<string, Brief>([
      [
        "src/detect.ts",
        // 30s with 6s floor per step: remaining = 18s shared 1/3 and 2/3 => 12s and 18s
        makeBrief("src/detect.ts", [
          { title: "Step 1", note: "First third", rows: [[0, 9]] },
          { title: "Step 2", note: "Remaining two thirds", rows: [[10, 29]] },
        ]),
      ],
      ["src/reviewer.ts", makeBrief("src/reviewer.ts", [{ title: "Only step", note: "All rows", rows: [[0, 14]] }])],
      ["scripts/simulate-hook.mjs", makeBrief("scripts/simulate-hook.mjs", [{ title: "Wrap step", note: "All rows", rows: [[0, 14]] }])],
    ])

    const selectedFiles: string[] = []
    const selectedSteps: number[] = []

    const { result, rerender } = renderHook(
      ({ activePath }: { activePath?: string }) => {
        const currentPath = activePath ?? "src/detect.ts"
        return useShownAutopilot({
          core,
          prId: "acme-meatfirewall-1",
          files,
          order,
          initialPath: "src/detect.ts",
          activePath,
          currentBrief: briefs.get(currentPath) ?? null,
          briefsStatus: "done",
          autoStart: true,
          onSelectFile: (p) => selectedFiles.push(p),
          onSelectStep: (idx) => selectedSteps.push(idx),
        })
      },
      { initialProps: { activePath: undefined as string | undefined } },
    )

    expect(result.current.state.status).toBe("playing")
    expect(result.current.state.currentPath).toBe("src/detect.ts")
    expect(result.current.state.stepIndex).toBe(0)
    expect(result.current.state.stepDurationMs).toBe(12_000)

    // Advance 12s -> step 1 (18s)
    await act(async () => {
      vi.advanceTimersByTime(12_000)
    })
    expect(result.current.state.stepIndex).toBe(1)
    expect(result.current.state.stepDurationMs).toBe(18_000)
    expect(selectedSteps).toEqual([0, 1])

    // Advance 18s -> finishes src/detect.ts, marks reviewed, skips reviewed context.ts & fresh-verdict prereview.ts -> reviewer.ts
    await act(async () => {
      vi.advanceTimersByTime(18_000)
    })
    expect(callSpy).toHaveBeenCalledWith("files.setReviewed", {
      prId: "acme-meatfirewall-1",
      path: "src/detect.ts",
      reviewed: true,
    })
    expect(result.current.state.currentPath).toBe("src/reviewer.ts")
    expect(selectedFiles).toEqual(["src/reviewer.ts"])

    // Rerender with src/reviewer.ts brief active; advance 30s -> wraps past bun.lock to earlier unreviewed simulate-hook.mjs
    rerender({ activePath: "src/reviewer.ts" })
    await act(async () => {
      vi.advanceTimersByTime(30_000)
    })
    expect(callSpy).toHaveBeenCalledWith("files.setReviewed", {
      prId: "acme-meatfirewall-1",
      path: "src/reviewer.ts",
      reviewed: true,
    })
    expect(result.current.state.currentPath).toBe("scripts/simulate-hook.mjs")

    // Finish the last unreviewed file -> marks reviewed and stops (status idle, running false)
    rerender({ activePath: "scripts/simulate-hook.mjs" })
    await act(async () => {
      vi.advanceTimersByTime(30_000)
    })
    expect(callSpy).toHaveBeenCalledWith("files.setReviewed", {
      prId: "acme-meatfirewall-1",
      path: "scripts/simulate-hook.mjs",
      reviewed: true,
    })
    expect(result.current.state.status).toBe("idle")
    expect(result.current.state.running).toBe(false)
  })

  it("advances exactly one step per duration under React StrictMode (no double-advance)", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const files = [makeFile({ path: "src/detect.ts", additions: 20, deletions: 10 })] // 30s
    const brief = makeBrief("src/detect.ts", [
      { title: "Step 1", note: "", rows: [[0, 9]] }, // 10s
      { title: "Step 2", note: "", rows: [[10, 19]] }, // 10s
      { title: "Step 3", note: "", rows: [[20, 29]] }, // 10s
    ])
    const selectedSteps: number[] = []

    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>
    const { result } = renderHook(
      () =>
        useShownAutopilot({
          core,
          prId: "acme-meatfirewall-1",
          files,
          order: ["src/detect.ts"],
          currentBrief: brief,
          briefsStatus: "done",
          autoStart: true,
          onSelectStep: (idx) => selectedSteps.push(idx),
        }),
      { wrapper },
    )

    expect(result.current.state.stepIndex).toBe(0)
    expect(result.current.state.stepDurationMs).toBe(10_000)

    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })
    // Must advance to step 1 (NOT skip to step 2!)
    expect(result.current.state.stepIndex).toBe(1)
    expect(selectedSteps).toEqual([0, 1])

    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })
    expect(result.current.state.stepIndex).toBe(2)
    expect(selectedSteps).toEqual([0, 1, 2])
  })

  it("pauses automatically on chat, change-request, submit, and model-picker", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const files = [makeFile({ path: "src/detect.ts" })]
    const brief = makeBrief("src/detect.ts", [{ title: "Step 1", note: "", rows: [[0, 9]] }])

    const { result, rerender } = renderHook(
      ({ pausedBy }: { pausedBy: AutopilotExternalPauses }) =>
        useShownAutopilot({
          core,
          prId: "acme-meatfirewall-1",
          files,
          order: ["src/detect.ts"],
          currentBrief: brief,
          briefsStatus: "done",
          pausedBy,
          autoStart: true,
        }),
      { initialProps: { pausedBy: {} } },
    )

    expect(result.current.state.status).toBe("playing")
    await act(async () => {
      vi.advanceTimersByTime(2_000)
    })
    expect(result.current.state.stepElapsedMs).toBe(2_000)

    const cases: Array<[AutopilotExternalPauses, string]> = [
      [{ chat: true }, "chat"],
      [{ changeRequest: true }, "change-request"],
      [{ submit: true }, "submit"],
      [{ modelPicker: true }, "model-picker"],
    ]

    for (const [flags, expectedReason] of cases) {
      rerender({ pausedBy: flags })
      expect(result.current.state.status).toBe("paused")
      expect(result.current.state.pausedBy).toContain(expectedReason)
      const before = result.current.state.stepElapsedMs
      await act(async () => {
        vi.advanceTimersByTime(5_000)
      })
      expect(result.current.state.stepElapsedMs).toBe(before)
    }

    // Clearing external pauses resumes playing
    rerender({ pausedBy: {} })
    expect(result.current.state.status).toBe("playing")
    await act(async () => {
      vi.advanceTimersByTime(1_000)
    })
    expect(result.current.state.stepElapsedMs).toBe(3_000)

    // Imperative pause("chat") stays paused until play()
    act(() => {
      result.current.pause("chat")
    })
    expect(result.current.state.status).toBe("paused")
    expect(result.current.state.pausedBy).toEqual(["chat"])
  })

  it("waits cleanly when a brief is pending and resumes once it arrives", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const files = [makeFile({ path: "src/detect.ts" }), makeFile({ path: "src/reviewer.ts" })]
    const brief = makeBrief("src/detect.ts", [{ title: "Step 1", note: "", rows: [[0, 9]] }])

    const { result, rerender } = renderHook(
      ({ currentBrief }: { currentBrief: Brief | null }) =>
        useShownAutopilot({
          core,
          prId: "acme-meatfirewall-1",
          files,
          order: ["src/detect.ts", "src/reviewer.ts"],
          currentBrief,
          briefsStatus: currentBrief ? "done" : "running",
          autoStart: true,
        }),
      { initialProps: { currentBrief: null as Brief | null } },
    )

    expect(result.current.state.status).toBe("waiting")
    expect(result.current.state.pausedBy).toContain("waiting-brief")

    // Advancing 60s must NOT advance past unbriefed file
    await act(async () => {
      vi.advanceTimersByTime(60_000)
      await Promise.resolve()
    })
    expect(result.current.state.currentPath).toBe("src/detect.ts")
    expect(result.current.state.stepElapsedMs).toBe(0)

    // Brief arrives -> starts ticking cleanly
    rerender({ currentBrief: brief })
    expect(result.current.state.status).toBe("playing")
    await act(async () => {
      vi.advanceTimersByTime(5_000)
    })
    expect(result.current.state.stepElapsedMs).toBe(5_000)
  })

  it("advances through large file chunks and marks completed chunks reviewed", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const focusSpy = vi.spyOn(core, "call")
    const chunks: DiffChunk[] = [
      {
        index: 0,
        ranges: [[0, 49]],
        startLine: 0,
        endLine: 50,
        header: "@@ -1,50 +1,50 @@",
        oldStart: 1,
        newStart: 1,
        additions: 500,
        deletions: 100,
      },
      {
        index: 1,
        ranges: [[50, 99]],
        startLine: 50,
        endLine: 100,
        header: "@@ -51,50 +51,50 @@",
        oldStart: 51,
        newStart: 51,
        additions: 500,
        deletions: 100,
      },
    ]
    const files = [
      makeFile({
        path: "src/chunks.ts",
        additions: 1000,
        deletions: 200,
        large: true,
        progress: { current: 0, reviewed: [], total: 2 },
      }),
      makeFile({ path: "src/detect.ts" }),
    ]
    const chunkBrief0 = makeBrief("src/chunks.ts", [{ title: "Chunk 0 step", note: "", rows: [[0, 49]] }], { chunkIndex: 0 })
    const onSelectChunk = vi.fn()

    const { result } = renderHook(() =>
      useShownAutopilot({
        core,
        prId: "acme-meatfirewall-1",
        files,
        order: ["src/chunks.ts", "src/detect.ts"],
        currentBrief: chunkBrief0,
        briefsStatus: "done",
        chunks,
        autoStart: true,
        onSelectChunk,
      }),
    )

    expect(result.current.state.currentChunkIndex).toBe(0)
    const duration = result.current.state.stepDurationMs
    expect(duration).toBeGreaterThanOrEqual(20_000)

    await act(async () => {
      vi.advanceTimersByTime(duration)
      await Promise.resolve()
    })

    expect(result.current.state.currentChunkIndex).toBe(1)
    expect(onSelectChunk).toHaveBeenCalledWith("src/chunks.ts", 1)
    expect(focusSpy).toHaveBeenCalledWith("files.focus", {
      prId: "acme-meatfirewall-1",
      path: "src/chunks.ts",
      chunkIndex: 1,
      markReviewed: 0,
    })
  })

  it("persists autopilot position via files.focus and restores it across remount", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const prView = await core.call("prs.get", { prId: "acme-meatfirewall-1" })
    const briefsState = await core.call("briefs.get", { prId: "acme-meatfirewall-1" })
    const byPath = new Map(briefsState.briefs.map((b) => [b.path, b]))

    const { result, unmount } = renderHook(() =>
      useShownAutopilot({
        core,
        prId: prView.pr.id,
        files: prView.files,
        order: prView.order,
        initialPath: prView.pr.autopilotPath,
        currentBrief: byPath.get(prView.pr.autopilotPath ?? "") ?? null,
        briefsStatus: "done",
      }),
    )

    // Initial position restored from mock PR's autopilotPath
    expect(result.current.state.currentPath).toBe("src/reviewer.ts")

    const nextTarget = prView.files.find((f) => !f.lowTouch && !f.pureRename && f.path !== prView.pr.autopilotPath)!.path

    // Move to another reviewable file
    await act(async () => {
      result.current.selectFile(nextTarget)
      await Promise.resolve()
    })
    expect(result.current.state.currentPath).toBe(nextTarget)

    // Unmount and re-fetch PR from core (simulating app restart)
    unmount()
    const reloaded = await core.call("prs.get", { prId: "acme-meatfirewall-1" })
    expect(reloaded.pr.autopilotPath).toBe(nextTarget)

    const { result: restored } = renderHook(() =>
      useShownAutopilot({
        core,
        prId: reloaded.pr.id,
        files: reloaded.files,
        order: reloaded.order,
        initialPath: reloaded.pr.autopilotPath,
        currentBrief: byPath.get(reloaded.pr.autopilotPath ?? "") ?? null,
        briefsStatus: "done",
      }),
    )
    expect(restored.current.state.currentPath).toBe(nextTarget)
  })

  it("renders AutopilotBar controls and wires play/pause/prev/next/restart", () => {
    const onToggle = vi.fn()
    const onPrev = vi.fn()
    const onNext = vi.fn()
    const onRestart = vi.fn()

    render(
      <AutopilotBar
        state={{
          status: "playing",
          running: true,
          pausedBy: [],
          currentPath: "src/reviewer.ts",
          currentFileIndex: 1,
          reviewableCount: 4,
          currentChunkIndex: undefined,
          chunkCount: 0,
          stepIndex: 1,
          stepCount: 4,
          stepElapsedMs: 5_000,
          stepDurationMs: 10_000,
          fileElapsedMs: 12_000,
          fileDurationMs: 30_000,
          stepProgress: 0.5,
          fileProgress: 0.4,
          remainingMs: 18_000,
          currentStep: { title: "Guard model switch", note: "", rows: [[1, 5]] },
        }}
        onToggle={onToggle}
        onPrev={onPrev}
        onNext={onNext}
        onRestart={onRestart}
      />,
    )

    expect(screen.getByText("Autopilot · Step 2 of 4")).toBeTruthy()
    expect(screen.getByText("Guard model switch")).toBeTruthy()
    expect(screen.getByText("0:18")).toBeTruthy()
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40")

    fireEvent.click(screen.getByRole("button", { name: "Pause autopilot" }))
    fireEvent.click(screen.getByRole("button", { name: "Previous step" }))
    fireEvent.click(screen.getByRole("button", { name: "Next step" }))
    fireEvent.click(screen.getByRole("button", { name: "Restart file" }))

    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onPrev).toHaveBeenCalledTimes(1)
    expect(onNext).toHaveBeenCalledTimes(1)
    expect(onRestart).toHaveBeenCalledTimes(1)
  })

  it("ticks at 4 Hz inside AutopilotBar via clock without re-rendering the host component", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const files = [makeFile({ path: "src/detect.ts", additions: 20, deletions: 10 })] // 30s
    const brief = makeBrief("src/detect.ts", [{ title: "Step 1", note: "", rows: [[0, 9]] }])
    let hostRenders = 0

    function Host() {
      hostRenders++
      const ap = useAutopilot({
        core,
        prId: "acme-meatfirewall-1",
        files,
        order: ["src/detect.ts"],
        currentBrief: brief,
        briefsStatus: "done",
        shown: shownAt("src/detect.ts"),
        autoStart: true,
      })
      return (
        <AutopilotBar
          state={ap.state}
          clock={ap.clock}
          onToggle={ap.toggle}
          onPrev={ap.prevStep}
          onNext={ap.nextStep}
          onRestart={ap.restartFile}
        />
      )
    }

    render(<Host />)
    expect(screen.getByText("0:30")).toBeTruthy()
    const rendersAfterMount = hostRenders

    // Advance 5 seconds (20 ticks at 250 ms): countdown updates in AutopilotBar, host renders 0 times.
    await act(async () => {
      vi.advanceTimersByTime(5_000)
    })
    expect(screen.getByText("0:25")).toBeTruthy()
    expect(hostRenders).toBe(rendersAfterMount)
  })
})
