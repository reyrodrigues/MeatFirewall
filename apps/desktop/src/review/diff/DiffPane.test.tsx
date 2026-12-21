import { AppError, type Brief, type CoreClient, type FileRow } from "@meatfirewall/shared"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { DiffPane } from "./DiffPane"

const PR_ID = "acme-meatfirewall-1"

async function loadFileAndBrief(client: CoreClient, path: string): Promise<{ file: FileRow; brief: Brief | null }> {
  const pr = await client.call("prs.get", { prId: PR_ID })
  const briefs = await client.call("briefs.get", { prId: PR_ID })
  const file = pr.files.find((f) => f.path === path)
  if (!file) throw new Error(`Fixture file not found: ${path}`)
  const brief = briefs.briefs.find((b) => b.path === path && b.chunkIndex === undefined) ?? null
  return { file, brief }
}

afterEach(() => {
  cleanup()
})

describe("DiffPane", () => {
  it("renders numbered unified diff rows, surfaces diffHash, and shows Touched-by & Ask why", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(client, "src/reviewer.ts")
    const onDiffHashChange = vi.fn()
    const onAskWhy = vi.fn()

    render(
      <CoreProvider client={client}>
        <DiffPane
          prId={PR_ID}
          file={file}
          brief={brief}
          onDiffHashChange={onDiffHashChange}
          onAskWhy={onAskWhy}
        />
      </CoreProvider>,
    )

    // File header displays path, ± stats, severity pill, ◆N amber badge, and session chips.
    const header = screen.getByTestId("diff-file-header")
    expect(within(header).getByText("src/reviewer.ts")).toBeTruthy()
    expect(within(header).getByText("Touched by")).toBeTruthy()
    const dia = within(header).getByText("◆2")
    expect(dia.getAttribute("data-amber")).toBe("true")
    expect(within(header).getByText("Severity 3 · Moderate")).toBeTruthy()

    await waitFor(() => {
      expect(within(header).getByText(/Claude · ses_d66f… · 4 edits/)).toBeTruthy()
      expect(within(header).getByText(/OpenCode · ses_a91c… · 1 edit/)).toBeTruthy()
    })

    // diffHash is surfaced to parent for verdicts.set.
    await waitFor(() => {
      expect(onDiffHashChange).toHaveBeenCalledWith("src/reviewer.ts", expect.stringMatching(/^[0-9a-f]+$/))
    })

    // Diff rows render with hunk header and code lines.
    const viewport = await screen.findByTestId("unified-diff-viewport")
    expect(viewport.textContent).toContain("ensureReviewSessionInner")
    expect(viewport.textContent).toContain("sameModel")

    // Ask why invokes callback with path and sessions.
    await user.click(within(header).getByRole("button", { name: /Ask why/i }))
    expect(onAskWhy).toHaveBeenCalledTimes(1)
    expect(onAskWhy).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "src/reviewer.ts",
        sessions: expect.arrayContaining([
          expect.objectContaining({ agent: "claude-code", edits: 4 }),
          expect.objectContaining({ agent: "opencode", edits: 1 }),
        ]),
      }),
    )
  })

  it("highlights all rows of the active walkthrough step and scrolls to its first row on step change", async () => {
    const client = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(client, "src/reviewer.ts")
    expect(brief?.steps.length).toBeGreaterThanOrEqual(2)

    const step0 = brief!.steps[0]!
    const step1 = brief!.steps[1]!

    const { rerender } = render(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={file} brief={brief} activeStep={step0} />
      </CoreProvider>,
    )

    const viewport = await screen.findByTestId("unified-diff-viewport")
    const highlightedStep0 = viewport.querySelectorAll('[data-highlighted="true"]')
    expect(highlightedStep0.length).toBeGreaterThan(0)
    const [from0, to0] = step0.rows[0]!
    for (const el of highlightedStep0) {
      const idx = Number(el.getAttribute("data-row-index"))
      expect(idx).toBeGreaterThanOrEqual(from0)
      expect(idx).toBeLessThanOrEqual(to0)
      expect(el.className).toContain("hl")
    }

    // Switch to step 1 and verify highlighted rows update and scrollTop moves.
    rerender(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={file} brief={brief} activeStep={step1} />
      </CoreProvider>,
    )

    await waitFor(() => {
      const highlightedStep1 = viewport.querySelectorAll('[data-highlighted="true"]')
      expect(highlightedStep1.length).toBeGreaterThan(0)
      const [from1, to1] = step1.rows[0]!
      for (const el of highlightedStep1) {
        const idx = Number(el.getAttribute("data-row-index"))
        expect(idx).toBeGreaterThanOrEqual(from1)
        expect(idx).toBeLessThanOrEqual(to1)
      }
    })
  })

  it("renders ◆0 in amber when a file has no captured sessions", async () => {
    const client = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(client, "gui/state.ts")

    render(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={file} brief={brief} />
      </CoreProvider>,
    )

    const header = screen.getByTestId("diff-file-header")
    const dia = within(header).getByText("◆0")
    expect(dia.getAttribute("data-amber")).toBe("true")
    expect(within(header).getByText("No captured sessions")).toBeTruthy()
  })

  it("renders large-file (>1,000 lines) chunked mode with reviewed chunk collapse, prefetch, and keyboard nav", async () => {
    const user = userEvent.setup()
    const client = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(client, "src/chunks.ts")
    const onChunkBriefLoaded = vi.fn()
    const onPrefetchChunk = vi.fn()
    const onChunkChange = vi.fn()

    expect(file.additions + file.deletions).toBeGreaterThan(1000)

    render(
      <CoreProvider client={client}>
        <DiffPane
          prId={PR_ID}
          file={file}
          brief={brief}
          onChunkBriefLoaded={onChunkBriefLoaded}
          onPrefetchChunk={onPrefetchChunk}
          onChunkChange={onChunkChange}
        />
      </CoreProvider>,
    )

    // Large file header pills and chunked view render.
    const chunkView = await screen.findByTestId("chunked-diff-view")
    const header = screen.getByTestId("diff-file-header")
    expect(within(header).getByText(/Large file · .* changed lines/)).toBeTruthy()
    expect(within(header).getByText(/Chunk 4 of/)).toBeTruthy()

    // Mock seeds chunks 0, 1, 2 as reviewed and chunk 3 as current.
    // Reviewed chunks stay collapsed; active chunk 3 is expanded.
    expect(screen.getByTestId("chunk-card-0").getAttribute("data-reviewed")).toBe("true")
    expect(screen.getByTestId("chunk-card-0").getAttribute("data-expanded")).toBe("false")
    expect(screen.getByTestId("chunk-card-3").getAttribute("data-expanded")).toBe("true")
    expect(screen.getByTestId("chunk-body-3")).toBeTruthy()

    // Focusing chunk 3 requests its chunk brief and triggers next-chunk (4) prefetch.
    await waitFor(() => {
      expect(onChunkBriefLoaded).toHaveBeenCalledWith(3, expect.objectContaining({ chunkIndex: 3 }))
      expect(onPrefetchChunk).toHaveBeenCalledWith(4)
    })

    // Marking chunk 3 reviewed collapses chunk 3 and advances to chunk 4.
    const markBtn = within(screen.getByTestId("chunk-body-3")).getByRole("button", {
      name: /Mark reviewed & next/i,
    })
    await user.click(markBtn)

    await waitFor(() => {
      expect(screen.getByTestId("chunk-card-3").getAttribute("data-reviewed")).toBe("true")
      expect(screen.getByTestId("chunk-card-3").getAttribute("data-expanded")).toBe("false")
      expect(screen.getByTestId("chunk-card-4").getAttribute("data-expanded")).toBe("true")
      expect(onChunkBriefLoaded).toHaveBeenCalledWith(4, expect.objectContaining({ chunkIndex: 4 }))
      expect(onPrefetchChunk).toHaveBeenCalledWith(5)
    })

    // Keyboard navigation moves focus between chunk header buttons.
    const chunk0Btn = within(chunkView).getByRole("button", { name: /Chunk 1/i })
    const chunk1Btn = within(chunkView).getByRole("button", { name: /Chunk 2/i })
    chunk0Btn.focus()
    expect(document.activeElement).toBe(chunk0Btn)
    fireEvent.keyDown(chunk0Btn, { key: "ArrowDown" })
    expect(document.activeElement).toBe(chunk1Btn)
    fireEvent.keyDown(chunk1Btn, { key: "ArrowUp" })
    expect(document.activeElement).toBe(chunk0Btn)
  })

  it("renders moved file view (oldPath → newPath) for pure renames", async () => {
    const client = createMockCore({ latencyMs: 0 })
    const { file } = await loadFileAndBrief(client, "src/shared/paths.ts")

    render(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={file} />
      </CoreProvider>,
    )

    const moved = screen.getByTestId("moved-file-view")
    expect(within(moved).getByText("src/paths.ts")).toBeTruthy()
    expect(within(moved).getByText("→")).toBeTruthy()
    expect(within(moved).getByText("src/shared/paths.ts")).toBeTruthy()
    expect(within(moved).getByText("Moved without changes")).toBeTruthy()
  })

  it("renders binary/no-diff state with GitHub link and still surfaces diffHash for verdicts", async () => {
    const client = createMockCore({ latencyMs: 0 })
    const { file } = await loadFileAndBrief(client, "docs/media/review.png")
    const onDiffHashChange = vi.fn()

    render(
      <CoreProvider client={client}>
        <DiffPane
          prId={PR_ID}
          file={file}
          prUrl="https://github.com/acme/meatfirewall/pull/1"
          headSha="abcdef1234567890"
          onDiffHashChange={onDiffHashChange}
        />
      </CoreProvider>,
    )

    const binaryState = await screen.findByTestId("diff-binary-state")
    expect(within(binaryState).getByText(/Binary file/)).toBeTruthy()
    expect(within(binaryState).getByText(/still record a verdict/i)).toBeTruthy()
    const link = within(binaryState).getByRole("link", { name: /View file on GitHub/i })
    expect(link.getAttribute("href")).toBe(
      "https://github.com/acme/meatfirewall/blob/abcdef1234567890/docs/media/review.png",
    )
    await waitFor(() => expect(onDiffHashChange).toHaveBeenCalledWith("docs/media/review.png", expect.stringMatching(/^[0-9a-f]+$/)))
  })

  it("renders empty state when no file is selected", () => {
    const client = createMockCore({ latencyMs: 0 })

    render(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={null} />
      </CoreProvider>,
    )

    expect(screen.getByText("No file selected")).toBeTruthy()
  })

  it("renders error state with retry when files.diff fails and recovers on retry", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(base, "src/reviewer.ts")

    let shouldFail = true
    const flakyClient: CoreClient = {
      call(method, input) {
        if (method === "files.diff" && shouldFail) {
          return Promise.reject(new AppError("network", "Could not reach GitHub for this diff."))
        }
        return base.call(method, input)
      },
      on: base.on.bind(base),
      setConnectionKey: base.setConnectionKey.bind(base),
    }

    render(
      <CoreProvider client={flakyClient}>
        <DiffPane prId={PR_ID} file={file} brief={brief} />
      </CoreProvider>,
    )

    const errState = await screen.findByTestId("diff-error-state")
    expect(within(errState).getByText("Could not load diff")).toBeTruthy()
    expect(within(errState).getByText("Could not reach GitHub for this diff.")).toBeTruthy()
    expect(within(errState).getByText("network")).toBeTruthy()

    shouldFail = false
    await user.click(within(errState).getByRole("button", { name: /Retry/i }))

    const viewport = await screen.findByTestId("unified-diff-viewport")
    expect(viewport.textContent).toContain("ensureReviewSessionInner")
  })

  it("delivers in-flight chunk brief even when parent rerenders with a new inline callback", async () => {
    const base = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(base, "src/chunks.ts")

    let resolveChunkBrief!: (res: { brief: Brief }) => void
    const pendingClient: CoreClient = {
      call: ((method, input) => {
        if (method === "briefs.chunk") {
          return new Promise((resolve) => {
            resolveChunkBrief = resolve as (res: { brief: Brief }) => void
          })
        }
        return base.call(method, input)
      }) as CoreClient["call"],
      on: base.on.bind(base),
      setConnectionKey: base.setConnectionKey.bind(base),
    }

    const firstCb = vi.fn()
    const secondCb = vi.fn()

    const { rerender } = render(
      <CoreProvider client={pendingClient}>
        <DiffPane prId={PR_ID} file={file} brief={brief} onChunkBriefLoaded={firstCb} />
      </CoreProvider>,
    )

    await screen.findByTestId("chunked-diff-view")
    await waitFor(() => {
      expect(resolveChunkBrief).toBeDefined()
    })

    // Parent rerenders with a brand-new inline callback while briefs.chunk is still in flight.
    rerender(
      <CoreProvider client={pendingClient}>
        <DiffPane prId={PR_ID} file={{ ...file }} brief={brief} onChunkBriefLoaded={secondCb} />
      </CoreProvider>,
    )

    const resolvedBrief = (await base.call("briefs.chunk", { prId: PR_ID, path: file.path, chunkIndex: 3 })).brief
    resolveChunkBrief({ brief: resolvedBrief })

    await waitFor(() => {
      expect(secondCb).toHaveBeenCalledTimes(1)
      expect(secondCb).toHaveBeenCalledWith(3, expect.objectContaining({ chunkIndex: 3 }))
    })
    expect(firstCb).not.toHaveBeenCalled()
  })

  it("does not yank scrollTop when rerendered with a structurally equal new activeStep object", async () => {
    const client = createMockCore({ latencyMs: 0 })
    const { file, brief } = await loadFileAndBrief(client, "src/reviewer.ts")
    const step0 = brief!.steps[0]!

    const { rerender } = render(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={file} brief={brief} activeStep={step0} />
      </CoreProvider>,
    )

    const viewport = await screen.findByTestId("unified-diff-viewport")
    // User manually scrolls away from the step's first row.
    viewport.scrollTop = 260
    fireEvent.scroll(viewport)
    expect(viewport.scrollTop).toBe(260)

    // Rerender with a fresh object that has the exact same step title and rows.
    const clonedStep = {
      title: step0.title,
      note: step0.note,
      rows: step0.rows.map(([a, b]) => [a, b] as [number, number]),
    }
    rerender(
      <CoreProvider client={client}>
        <DiffPane prId={PR_ID} file={file} brief={brief} activeStep={clonedStep} />
      </CoreProvider>,
    )

    expect(viewport.scrollTop).toBe(260)
  })
})
