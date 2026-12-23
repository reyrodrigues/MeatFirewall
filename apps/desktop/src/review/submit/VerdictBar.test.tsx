import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { CoreClient, FileRow, Input, Method, Output } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { VerdictBar, SubmitReadinessButton, computeSubmitReadiness } from "./index"

afterEach(cleanup)

function spyCore(base: CoreClient) {
  const calls: Array<{ method: Method; input: unknown }> = []
  const client: CoreClient = {
    call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
      calls.push({ method, input })
      return base.call(method, input)
    },
    on: base.on.bind(base),
    setConnectionKey: base.setConnectionKey.bind(base),
  }
  return { client, calls }
}

function makeFile(overrides: Partial<FileRow> = {}): FileRow {
  return {
    path: "src/reviewer.ts",
    previousPath: null,
    status: "modified",
    additions: 40,
    deletions: 10,
    hasDiff: true,
    sessionCount: 2,
    large: false,
    pureRename: false,
    lowTouch: false,
    lowTouchReason: null,
    diffHash: "abc12345",
    reviewed: false,
    verdict: null,
    verdictStale: false,
    progress: null,
    ...overrides,
  }
}

describe("VerdictBar & SubmitReadinessButton (WP 2E)", () => {
  it("passes diffHash to verdicts.set when approving a file", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ latencyMs: 0 })
    const { client, calls } = spyCore(mock)
    const onVerdictChanged = vi.fn()
    const prId = "acme-meatfirewall-1"
    const view = await mock.call("prs.get", { prId })
    const file = view.files.find((f) => f.path === "src/reviewer.ts")!
    const diffRes = await mock.call("files.diff", { prId, path: file.path })

    render(
      <CoreProvider client={client}>
        <VerdictBar
          prId={prId}
          file={file}
          diffHash={diffRes.diffHash}
          onVerdictChanged={onVerdictChanged}
        />
      </CoreProvider>,
    )

    await user.click(screen.getByRole("button", { name: /^approve$/i }))

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "verdicts.set",
        input: {
          prId,
          path: "src/reviewer.ts",
          diffHash: diffRes.diffHash,
          verdict: "approved",
        },
      })
    })
    expect(onVerdictChanged).toHaveBeenCalledWith(
      expect.objectContaining({ verdict: "approved", diffHash: diffRes.diffHash }),
    )
  })

  it("opens inline Request changes composer with banner & Cancel, and sends diffHash + note on save", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ latencyMs: 0 })
    const { client, calls } = spyCore(mock)
    const onRequestChangesOpenChange = vi.fn()
    const prId = "acme-meatfirewall-1"
    const view = await mock.call("prs.get", { prId })
    const file = view.files.find((f) => f.path === "src/reviewer.ts")!
    const diffRes = await mock.call("files.diff", { prId, path: file.path })

    render(
      <CoreProvider client={client}>
        <VerdictBar
          prId={prId}
          file={file}
          diffHash={diffRes.diffHash}
          onRequestChangesOpenChange={onRequestChangesOpenChange}
        />
      </CoreProvider>,
    )

    // Open composer
    await user.click(screen.getByRole("button", { name: /request changes/i }))
    expect(screen.getByRole("region", { name: /request changes composer/i })).toBeTruthy()
    expect(screen.getByText(/requesting changes on/i)).toBeTruthy()
    expect(onRequestChangesOpenChange).toHaveBeenCalledWith(true)

    // Cancel closes without calling verdicts.set
    await user.click(screen.getAllByRole("button", { name: /^cancel$/i })[0]!)
    expect(screen.queryByRole("region", { name: /request changes composer/i })).toBeNull()
    expect(calls.filter((c) => c.method === "verdicts.set")).toHaveLength(0)

    // Re-open, type note in TextField, and save
    await user.click(screen.getByRole("button", { name: /request changes/i }))
    const textarea = screen.getByLabelText(/change request note for src\/reviewer\.ts/i)
    await user.type(textarea, "Please handle null session IDs before switching models.")
    await user.click(screen.getByRole("button", { name: /save change request/i }))

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "verdicts.set",
        input: {
          prId,
          path: "src/reviewer.ts",
          diffHash: diffRes.diffHash,
          verdict: "changes",
          note: "Please handle null session IDs before switching models.",
        },
      })
    })
  })

  it("disables Approve and Request changes with 'Loading diff…' when diffHash is not yet present", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ latencyMs: 0 })
    const { client, calls } = spyCore(mock)
    const file = makeFile({ path: "src/reviewer.ts", diffHash: "file-row-hash" })

    render(
      <CoreProvider client={client}>
        <VerdictBar prId="acme-meatfirewall-1" file={file} />
      </CoreProvider>,
    )

    const approveBtn = screen.getByRole("button", { name: /^approve$/i }) as HTMLButtonElement
    const changesBtn = screen.getByRole("button", { name: /request changes/i }) as HTMLButtonElement
    expect(approveBtn.disabled).toBe(true)
    expect(changesBtn.disabled).toBe(true)
    expect(screen.getByTestId("verdict-loading-diff").textContent).toContain("Loading diff…")

    await user.click(approveBtn)
    await user.click(changesBtn)
    expect(calls.filter((c) => c.method === "verdicts.set")).toHaveLength(0)
  })

  it("shows 'Changed since you decided' warning when verdict diffHash differs from current diffHash", () => {
    const mock = createMockCore({ latencyMs: 0 })
    const staleFile = makeFile({
      path: "src/prereview.ts",
      diffHash: "new-hash-999",
      verdictStale: false,
      verdict: { verdict: "approved", at: 1000, diffHash: "old-hash-111" },
    })

    render(
      <CoreProvider client={mock}>
        <VerdictBar prId="acme-meatfirewall-1" file={staleFile} diffHash="new-hash-999" />
      </CoreProvider>,
    )

    expect(screen.getByText(/changed since you decided/i)).toBeTruthy()
    expect(screen.getByRole("button", { name: /re-approve/i })).toBeTruthy()
  })

  it("keeps Submit disabled until all non-low-touch files have fresh verdicts", async () => {
    const user = userEvent.setup()
    const onOpenSubmit = vi.fn()

    const fileA = makeFile({
      path: "src/a.ts",
      diffHash: "hA",
      verdict: { verdict: "approved", at: 1, diffHash: "hA" },
    })
    const fileBStale = makeFile({
      path: "src/b.ts",
      diffHash: "hB-new",
      verdictStale: true,
      verdict: { verdict: "approved", at: 1, diffHash: "hB-old" },
    })
    const lowTouch = makeFile({
      path: "package-lock.json",
      lowTouch: true,
      lowTouchReason: "Lockfile",
      verdict: null,
    })

    // Case 1: one stale file -> Submit disabled
    const { rerender } = render(
      <SubmitReadinessButton files={[fileA, fileBStale, lowTouch]} onOpenSubmit={onOpenSubmit} />,
    )
    expect((screen.getByRole("button", { name: /submit review/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/1 file to review again/i)).toBeTruthy()

    // Case 2: one undecided file -> Submit disabled
    const fileBUndecided = makeFile({ path: "src/b.ts", diffHash: "hB-new", verdict: null })
    rerender(
      <SubmitReadinessButton files={[fileA, fileBUndecided, lowTouch]} onOpenSubmit={onOpenSubmit} />,
    )
    expect((screen.getByRole("button", { name: /submit review/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole("button", { name: /submit review/i }).title).toBe("1 file left to review first")
    expect(screen.getByText("1 file left to review first")).toBeTruthy()

    // Case 3: all non-low-touch files have fresh verdicts (low-touch still undecided) -> Submit enabled
    const fileBFresh = makeFile({
      path: "src/b.ts",
      diffHash: "hB-new",
      verdict: { verdict: "changes", note: "Fix edge case", at: 2, diffHash: "hB-new" },
    })
    const readiness = computeSubmitReadiness([fileA, fileBFresh, lowTouch])
    expect(readiness.ready).toBe(true)
    expect(readiness.approvedCount).toBe(1)
    expect(readiness.changesCount).toBe(1)

    rerender(
      <SubmitReadinessButton files={[fileA, fileBFresh, lowTouch]} onOpenSubmit={onOpenSubmit} />,
    )
    const submitBtn = screen.getByRole("button", { name: /submit review/i }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(false)
    await user.click(submitBtn)
    expect(onOpenSubmit).toHaveBeenCalledTimes(1)
  })
})
