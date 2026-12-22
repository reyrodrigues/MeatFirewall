// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { Brief } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge/index.tsx"
import { createMockCore } from "../../bridge/mock/index.ts"
import { BriefPane } from "./BriefPane.tsx"
import { useBriefs } from "./useBriefs.ts"

const SAMPLE_BRIEF: Brief = {
  v: 2,
  path: "src/reviewer.ts",
  lowTouch: false,
  severity: 3,
  title: "Guard model switch before resuming session",
  what: "Added a model equality check and `switchModel` call inside `ensureReviewSessionInner`.",
  why: "Before, changing the reviewer model after reopening a PR was silently ignored.",
  intent: "matches",
  concerns: [
    "Switching happens before verifying the session still exists; stale IDs surface an error.",
  ],
  steps: [
    { title: "Refresh the PR record", note: "Compare requested vs stored model", rows: [[0, 4]] },
    { title: "Switch reviewer model", note: "Persist before resuming", rows: [[5, 11]] },
    { title: "Keep stale-session error path", note: "Unchanged behavior", rows: [[12, 18]] },
  ],
  sessions: ["ses_d66f"],
  diffHash: "abc123",
  model: "claude-sonnet-5-6",
  origin: "local",
  createdAt: 1_700_000_000_000,
}

afterEach(() => {
  cleanup()
})

describe("BriefPane (§5.1, §7.1, §7.2)", () => {
  it("renders title as lead line, Moderate severity for 3, collapsed What changed, Why, concerns, and clickable steps", () => {
    const onSelectStep = vi.fn()
    const onRebrief = vi.fn()

    render(
      <BriefPane
        brief={SAMPLE_BRIEF}
        briefsStatus="done"
        activeStepIndex={1}
        onSelectStep={onSelectStep}
        onRebrief={onRebrief}
      />,
    )

    // Lead line is brief.title
    expect(screen.getByRole("heading", { level: 3, name: SAMPLE_BRIEF.title })).toBeTruthy()
    // Severity 3 reads "Moderate" (§7.1)
    expect(screen.getByText("Severity 3 · Moderate")).toBeTruthy()
    // Intent badge
    expect(screen.getByText("As asked")).toBeTruthy()
    expect(screen.getByText("Written by claude-sonnet-5-6")).toBeTruthy()

    // "What changed" is collapsed by default (§7.1 departure)
    const toggle = screen.getByRole("button", { name: /What changed/i })
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByText(/ensureReviewSessionInner/)).toBeNull()

    // Expanding reveals "What changed" content
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText(/ensureReviewSessionInner/)).toBeTruthy()

    // Why & Concerns
    expect(screen.getByText(/silently ignored/)).toBeTruthy()
    expect(screen.getByText(/stale IDs surface an error/)).toBeTruthy()

    // Walkthrough steps: step 0 done, step 1 active, clicking step 2 fires callback
    const stepButtons = screen.getAllByRole("button", { name: /Refresh|Switch|Keep/ })
    expect(stepButtons).toHaveLength(3)
    expect(stepButtons[1]!.getAttribute("aria-current")).toBe("step")

    fireEvent.click(stepButtons[2]!)
    expect(onSelectStep).toHaveBeenCalledWith(2, SAMPLE_BRIEF.steps[2])

    // Re-brief button
    fireEvent.click(screen.getByRole("button", { name: "Re-brief every file" }))
    fireEvent.click(screen.getByRole("button", { name: "Re-brief all files" }))
    expect(onRebrief).toHaveBeenCalledTimes(1)
  })

  it("says whose brief it is when it came with the PR", () => {
    render(
      <BriefPane
        brief={{ ...SAMPLE_BRIEF, origin: "imported", importedFrom: "https://github.com/acme/worker/pull/412#issuecomment-1001" }}
        remoteContext={{
          url: "https://github.com/acme/worker/pull/412#issuecomment-1001",
          author: "dana",
          updatedAt: "2026-12-21T19:00:00Z",
          files: 9,
          sessions: 2,
          reusedBriefs: 5,
        }}
      />,
    )

    expect(screen.getByText("From @dana")).toBeTruthy()
  })

  it("renders loading/pending state with progress bar", () => {
    render(
      <BriefPane
        brief={null}
        briefsStatus="running"
        progress={{ done: 4, total: 12 }}
      />,
    )

    expect(screen.getByText("Generating brief…")).toBeTruthy()
    expect(screen.getByText("4 / 12")).toBeTruthy()
    const bar = screen.getByRole("progressbar", { name: "Brief generation progress" })
    expect(bar.getAttribute("aria-valuenow")).toBe("4")
    expect(bar.getAttribute("aria-valuemax")).toBe("12")
  })

  it("renders brief-failed error state with Retry button", () => {
    const onRetry = vi.fn()
    render(
      <BriefPane
        brief={{ ...SAMPLE_BRIEF, title: "", what: "", why: "", steps: [], error: "The model host rejected the request (401)." }}
        briefsStatus="error"
        onRetry={onRetry}
      />,
    )

    expect(screen.getByRole("alert")).toBeTruthy()
    expect(screen.getByText("Brief failed")).toBeTruthy()
    expect(screen.getByText(/rejected the request \(401\)/)).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("names the chunk for large files", () => {
    render(
      <BriefPane
        brief={{ ...SAMPLE_BRIEF, chunkIndex: 3, title: "Paired replacement slicing" }}
        chunkIndex={3}
      />,
    )

    expect(screen.getByRole("region", { name: "Brief of chunk 4" })).toBeTruthy()
    expect(screen.getByText("Why this chunk changed")).toBeTruthy()
    expect(screen.getByRole("heading", { level: 3, name: "Paired replacement slicing" })).toBeTruthy()
  })

  it("useBriefs + BriefPane loads briefs from mock core and triggers force rebrief", async () => {
    const core = createMockCore({ latencyMs: 0 })
    const callSpy = vi.spyOn(core, "call")

    function Harness() {
      const { state, briefsByPath, loading, error, rebrief } = useBriefs("acme-meatfirewall-1")
      return (
        <BriefPane
          brief={briefsByPath.get("src/reviewer.ts") ?? null}
          loading={loading && !state}
          briefsStatus={state?.status ?? "idle"}
          progress={state ? { done: state.done, total: state.total } : undefined}
          briefsError={error?.message ?? state?.error ?? null}
          onRebrief={() => void rebrief()}
        />
      )
    }

    render(
      <CoreProvider client={core}>
        <Harness />
      </CoreProvider>,
    )

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 3 })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole("button", { name: "Re-brief every file" }))
    fireEvent.click(screen.getByRole("button", { name: "Re-brief all files" }))
    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith("briefs.start", {
        prId: "acme-meatfirewall-1",
        force: true,
        model: undefined,
      })
    })
  })
})
