import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AppError, type CoreClient, type Input, type Method, type Output, type SubmitPlan } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { NormalSubmitDialog } from "./index"

afterEach(cleanup)

function createInterceptingCore(
  base: CoreClient,
  overrides: Partial<{
    [M in Method]: (input: Input<M>, fallback: () => Promise<Output<M>>) => Promise<Output<M>>
  }>,
) {
  const calls: Array<{ method: Method; input: unknown }> = []
  const client: CoreClient = {
    call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
      calls.push({ method, input })
      const handler = overrides[method]
      if (handler) {
        return handler(input, () => base.call(method, input))
      }
      return base.call(method, input)
    },
    on: base.on.bind(base),
    setConnectionKey: base.setConnectionKey.bind(base),
  }
  return { client, calls }
}

describe("NormalSubmitDialog (WP 2E)", () => {
  it("lists change-request notes, unseen files, and secret findings (redacted by default with keepSecrets toggle) and never publishes before Publish", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ scenario: "third-party", latencyMs: 0 })
    const prId = "acme-worker-42"

    const secretId = "sec-ghp-1"
    const { client, calls } = createInterceptingCore(base, {
      "submit.plan": async (input) => {
        const keep = input.keepSecrets ?? []
        const kept = keep.includes(secretId)
        const plan: SubmitPlan = {
          event: "REQUEST_CHANGES",
          self: false,
          ready: true,
          decided: 3,
          total: 3,
          approved: ["src/a.ts", "src/b.ts"],
          changes: [{ path: "src/queue.ts", note: "Guard against duplicate deliveries." }],
          stale: [],
          summary: "1 file needs changes.",
          body: `1 file needs changes.\n- \`src/queue.ts\`: Guard against duplicate deliveries. (${kept ? "ghp_REALTOKEN123" : "[redacted]"})`,
          headSha: "deadbeef1234",
          planHash: kept ? "plan-kept" : "plan-redacted",
          secrets: [
            {
              id: secretId,
              kind: "GitHub token",
              where: "change note on src/queue.ts",
              preview: "ghp_…123",
            },
          ],
          comments: [],
          unseen: ["assets/logo.png", "fixtures/huge.bin"],
        }
        return plan
      },
      "submit.review": async () => ({ ok: true }),
    })

    const onPublished = vi.fn()
    const onClose = vi.fn()

    render(
      <CoreProvider client={client}>
        <NormalSubmitDialog open prId={prId} onClose={onClose} onPublished={onPublished} />
      </CoreProvider>,
    )

    // Change request notes shown
    expect(await screen.findByText("src/queue.ts")).toBeTruthy()
    expect(screen.getByText("Guard against duplicate deliveries.")).toBeTruthy()

    // Unseen files shown
    expect(screen.getByText(/nobody has read these 2 files/i)).toBeTruthy()
    expect(screen.getByText("assets/logo.png")).toBeTruthy()
    expect(screen.getByText("fixtures/huge.bin")).toBeTruthy()

    // Secret scan findings shown, redacted by default
    expect(screen.getByText(/1 possible secret found/i)).toBeTruthy()
    expect(screen.getByText(/unless you tick it/i)).toBeTruthy()
    const keepCheckbox = screen.getByRole("checkbox", { name: /send as it is/i }) as HTMLInputElement
    expect(keepCheckbox.checked).toBe(false)

    // Open preview and verify redacted text
    await user.click(screen.getByRole("button", { name: /^preview$/i }))
    expect(screen.getByTestId("normal-review-preview").textContent).toContain("[redacted]")

    // Nothing has been sent to submit.review yet (§6 #17)
    expect(calls.filter((c) => c.method === "submit.review")).toHaveLength(0)

    // Toggle keepSecrets on -> re-runs submit.plan with keepSecrets
    await user.click(keepCheckbox)
    expect(keepCheckbox.checked).toBe(true)
    await waitFor(() => {
      expect(screen.getByTestId("normal-review-preview").textContent).toContain("ghp_REALTOKEN123")
    })

    // Still nothing published until Publish is clicked
    expect(calls.filter((c) => c.method === "submit.review")).toHaveLength(0)

    // Click Publish
    await user.click(screen.getByRole("button", { name: /publish change requests/i }))

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "submit.review",
        input: expect.objectContaining({
          prId,
          event: "REQUEST_CHANGES",
          keepSecrets: [secretId],
          expectedHeadSha: "deadbeef1234",
          planHash: "plan-kept",
        }),
      })
    })
    expect(onPublished).toHaveBeenCalledWith({ event: "REQUEST_CHANGES", headSha: "deadbeef1234" })
    expect(onClose).toHaveBeenCalled()
  })

  it("refreshes and shows what changed instead of publishing when head_moved occurs", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ scenario: "third-party", latencyMs: 0 })
    const prId = "acme-worker-42"
    let moved = false

    const { client, calls } = createInterceptingCore(base, {
      "submit.plan": async () => ({
        event: "APPROVE",
        self: false,
        ready: !moved,
        decided: moved ? 1 : 2,
        total: 2,
        approved: moved ? ["src/a.ts"] : ["src/a.ts", "src/queue.ts"],
        changes: [],
        stale: moved ? ["src/queue.ts"] : [],
        summary: "Looks good.",
        body: "Looks good.",
        headSha: moved ? "newsha999999" : "oldsha111111",
        planHash: moved ? "plan-new" : "plan-old",
        secrets: [],
        comments: [],
        unseen: [],
      }),
      "submit.review": async () => {
        moved = true
        throw new AppError("head_moved", "New commits were pushed while you were reviewing.", {
          headSha: "newsha999999",
        })
      },
      "prs.refresh": async (_input, fallback) => {
        const view = await fallback()
        return {
          ...view,
          details: view.details ? { ...view.details, headSha: "newsha999999" } : null,
          files: view.files.map((f) => (f.path === "src/queue.ts" ? { ...f, verdictStale: true } : f)),
        }
      },
    })

    const onPublished = vi.fn()
    render(
      <CoreProvider client={client}>
        <NormalSubmitDialog open prId={prId} onClose={vi.fn()} onPublished={onPublished} />
      </CoreProvider>,
    )

    const publishBtn = await screen.findByRole("button", { name: /publish approval/i })
    await user.click(publishBtn)

    expect(await screen.findByText(/nothing was published: new commits arrived/i)).toBeTruthy()
    expect(screen.getAllByText("src/queue.ts").length).toBeGreaterThan(0)
    expect(calls.some((c) => c.method === "prs.refresh")).toBe(true)
    expect(onPublished).not.toHaveBeenCalled()
    expect((screen.getByRole("button", { name: /publish approval/i }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("context for the next reviewer", () => {
  const ready: SubmitPlan = {
    event: "REQUEST_CHANGES",
    self: false,
    ready: true,
    decided: 1,
    total: 1,
    approved: [],
    changes: [{ path: "src/a.ts", note: "Rename it." }],
    stale: [],
    summary: "s",
    body: "s",
    headSha: "deadbeef1234",
    planHash: "p",
    secrets: [],
    comments: [],
    unseen: [],
    sharedContext: { body: "WORKED-OUT" },
  }
  const open = (plan: SubmitPlan, sent: Output<"submit.review">) => {
    const { client } = createInterceptingCore(createMockCore({ scenario: "no-context", latencyMs: 0 }), {
      "submit.plan": async () => plan,
      "submit.review": async () => sent,
    })
    const onPublished = vi.fn()
    const onClose = vi.fn()
    render(
      <CoreProvider client={client}>
        <NormalSubmitDialog open prId="acme-worker-42" onClose={onClose} onPublished={onPublished} />
      </CoreProvider>,
    )
    return { onPublished, onClose, user: userEvent.setup() }
  }

  it("shows the exact comment first, and only when there is one", async () => {
    const { user } = open(ready, { ok: true })
    const section = await screen.findByRole("region", { name: "Context for the next reviewer" })
    await user.click(section.querySelector("button")!)
    expect(screen.getByTestId("shared-context-preview").textContent).toBe("WORKED-OUT")
    cleanup()
    open({ ...ready, sharedContext: null }, { ok: true })
    await screen.findByText("Rename it.")
    expect(screen.queryByText("Context for the next reviewer")).toBeNull()
  })

  it("says when the review is out but the context is not, and then finishes", async () => {
    const { user, onPublished, onClose } = open(ready, { ok: true, contextError: "GitHub is down." })
    const publish = await screen.findByRole("button", { name: "Publish change requests" })
    await waitFor(() => expect((publish as HTMLButtonElement).disabled).toBe(false))
    await user.click(publish)
    expect(await screen.findByText(/GitHub is down\. Your review itself is on the pull request\./)).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Done" }))
    expect(onPublished).toHaveBeenCalledWith({ event: "REQUEST_CHANGES", headSha: "deadbeef1234" })
    expect(onClose).toHaveBeenCalled()
  })

  it("says when the host did not take all of it as asked", async () => {
    const { user, onPublished } = open(ready, { ok: true, notice: "It does not count as a change request." })
    const publish = await screen.findByRole("button", { name: "Publish change requests" })
    await waitFor(() => expect((publish as HTMLButtonElement).disabled).toBe(false))
    await user.click(publish)
    expect(await screen.findByText("It does not count as a change request.")).toBeTruthy()
    expect(screen.queryByText(/next reviewer does not get/)).toBeNull()
    await user.click(screen.getByRole("button", { name: "Done" }))
    expect(onPublished).toHaveBeenCalled()
  })
})
