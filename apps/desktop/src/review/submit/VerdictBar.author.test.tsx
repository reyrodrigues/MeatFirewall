import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { VerdictBar } from "./VerdictBar"

afterEach(cleanup)

it("an author checks, flags and uploads; nothing says approve", async () => {
  const core = createMockCore({ latencyMs: 0 })
  const { prs } = await core.call("prs.list", {})
  const view = await core.call("prs.get", { prId: prs[0]!.id })
  const files = view.files.map((f) => ({
    ...f,
    verdictStale: false,
    verdict: {
      verdict: f === view.files[0] ? ("changes" as const) : ("approved" as const),
      note: "look here",
      diffHash: f.diffHash,
      at: 1,
    },
  }))
  const { container } = render(
    <CoreProvider client={core}>
      <VerdictBar prId={prs[0]!.id} file={files[0]!} diffHash={files[0]!.diffHash} files={files} isSelfReview onOpenSubmit={vi.fn()} />
    </CoreProvider>,
  )
  expect(screen.getByRole("button", { name: "Looks good" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "Flagged for colleagues" }).textContent).toBe("Flagged")
  // A flag does not hold the upload back.
  expect((screen.getByRole("button", { name: "Upload context" }) as HTMLButtonElement).disabled).toBe(false)
  expect(container.textContent).not.toMatch(/approve|submit/i)
})
