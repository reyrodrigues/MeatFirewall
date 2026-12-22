import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AppError, type CoreClient, type Input, type Method, type Output } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { SelfReviewPublishDialog, SubmitDialog } from "./index"

afterEach(cleanup)

function createInterceptingCore(
  base: CoreClient,
  overrides: Partial<{
    [M in Method]: (input: Input<M>, fallback: () => Promise<Output<M>>) => Promise<Output<M>>
  }> = {},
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

describe("SelfReviewPublishDialog & SubmitDialog (WP 2E)", () => {
  it("shows exact Preview via submit.contextPreview, secret scan (redacted by default), trimmed notice, and cloud checkbox with sign-in", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ scenario: "self", latencyMs: 0 })
    const prId = "acme-meatfirewall-1"
    const view = await base.call("prs.get", { prId })
    const { client, calls } = createInterceptingCore(base)
    const onCloudSignIn = vi.fn()

    render(
      <CoreProvider client={client}>
        <SelfReviewPublishDialog
          open
          prId={prId}
          expectedHeadSha={view.details!.headSha}
          checkedCount={8}
          cloudSignedIn={false}
          onCloudSignIn={onCloudSignIn}
          onClose={vi.fn()}
        />
      </CoreProvider>,
    )

    // Wait for initial preview to load
    expect(await screen.findByText(/upload context for your colleagues/i)).toBeTruthy()

    // Trimmed-content notice (mock MAIN_PR has a large file so dropped is populated)
    expect(screen.getByText(/some content was trimmed to fit github's comment limit/i)).toBeTruthy()
    expect(screen.getByText(/older edit snippets for src\/chunks\.ts/i)).toBeTruthy()

    // Secret scan: redacted by default
    expect(screen.getByText(/secret scan: 1 possible secret found/i)).toBeTruthy()
    const keepCheckbox = screen.getByRole("checkbox", { name: /keep unredacted/i }) as HTMLInputElement
    expect(keepCheckbox.checked).toBe(false)

    // Preview button opens exact comment text
    await user.click(screen.getByRole("button", { name: /^preview$/i }))
    const previewBox = screen.getByTestId("context-preview-body")
    expect(previewBox.textContent).toContain("<!-- meatfirewall-context v1 -->")
    expect(previewBox.textContent).toContain("[redacted]")
    expect(previewBox.textContent).not.toContain("sk-example-not-a-real-key")

    // Toggling keepSecrets updates preview text via submit.contextPreview
    await user.click(keepCheckbox)
    await waitFor(() => {
      expect(screen.getByTestId("context-preview-body").textContent).toContain("sk-example-not-a-real-key")
    })

    // Cloud option MUST be a checkbox (not a radio button) and note link readability (§4.9, §5.5)
    const cloudCheckbox = screen.getByRole("checkbox", {
      name: /also store full context in meatfirewall cloud/i,
    }) as HTMLInputElement
    expect(cloudCheckbox.type).toBe("checkbox")
    expect(screen.queryByRole("radio")).toBeNull()
    expect(screen.getByText(/anyone holding the link can read that context/i)).toBeTruthy()

    // Signed out offers Sign in button
    const signInBtn = screen.getByRole("button", { name: /^sign in$/i })
    await user.click(signInBtn)
    expect(onCloudSignIn).toHaveBeenCalledTimes(1)

    // Nothing sent to submit.context yet
    expect(calls.filter((c) => c.method === "submit.context")).toHaveLength(0)
  })

  it("sends the previewed note and hash, and re-previews on conflict", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ scenario: "self", latencyMs: 0 })
    const prId = "acme-meatfirewall-1"
    const view = await base.call("prs.get", { prId })
    let contextAttempts = 0

    const { client, calls } = createInterceptingCore(base, {
      "submit.context": async (_input, fallback) => {
        contextAttempts++
        if (contextAttempts === 1) {
          throw new AppError("conflict", "The comment differs from the preview. Open the preview again, then publish.")
        }
        return fallback()
      },
    })

    const onPublished = vi.fn()
    render(
      <CoreProvider client={client}>
        <SelfReviewPublishDialog
          open
          prId={prId}
          expectedHeadSha={view.details!.headSha}
          onClose={vi.fn()}
          onPublished={onPublished}
        />
      </CoreProvider>,
    )

    await screen.findByText(/upload context for your colleagues/i)

    // Type a summary note
    const noteField = screen.getByLabelText(/context publish summary/i)
    await user.type(noteField, "Ready for external review.")

    await waitFor(() => expect((screen.getByRole("button", { name: /^upload context$/i }) as HTMLButtonElement).disabled).toBe(false), { timeout: 3000 })

    // First publish triggers conflict -> re-previews automatically and opens preview
    await user.click(screen.getByRole("button", { name: /^upload context$/i }))

    expect((await screen.findByTestId("publish-conflict")).textContent).toContain("The comment differs from the preview.")
    expect(onPublished).not.toHaveBeenCalled()

    // Second publish sends the hash of the preview fetched after the conflict
    await user.click(screen.getByRole("button", { name: /^upload context$/i }))

    await waitFor(() => {
      expect(onPublished).toHaveBeenCalledTimes(1)
    })

    const submitCalls = calls.filter((c) => c.method === "submit.contextPreview" || c.method === "submit.context")
    const lastTwo = submitCalls.slice(-2)
    expect(lastTwo[0]).toEqual({
      method: "submit.contextPreview",
      input: { prId, note: "Ready for external review.", keepSecrets: [] },
    })
    expect(lastTwo[1]).toEqual({
      method: "submit.context",
      input: {
        prId,
        note: "Ready for external review.",
        keepSecrets: [],
        expectedHeadSha: view.details!.headSha,
        previewHash: expect.any(String),
      },
    })
  })

  it("recovers from partial failure when minimizing the comment fails (retries resolving)", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ scenario: "self", latencyMs: 0 })
    const prId = "acme-meatfirewall-1"
    const view = await base.call("prs.get", { prId })
    let attempt = 0

    const { client } = createInterceptingCore(base, {
      "submit.context": async (_input, fallback) => {
        attempt++
        const res = await fallback()
        if (attempt === 1) {
          return { ...res, resolved: false }
        }
        return { ...res, resolved: true }
      },
    })

    const onPublished = vi.fn()
    const onClose = vi.fn()

    render(
      <CoreProvider client={client}>
        <SelfReviewPublishDialog
          open
          prId={prId}
          expectedHeadSha={view.details!.headSha}
          onClose={onClose}
          onPublished={onPublished}
        />
      </CoreProvider>,
    )

    await screen.findByText(/upload context for your colleagues/i)
    await user.click(screen.getByRole("button", { name: /^upload context$/i }))

    // Enters partial-failure recovery showing comment succeeded and minimize failed
    expect(await screen.findByTestId("partial-failure-recovery")).toBeTruthy()
    expect(screen.getByText(/context comment posted to github/i)).toBeTruthy()
    expect(screen.getByText(/resolving comment failed/i)).toBeTruthy()

    // Retry ONLY resolving comment
    await user.click(screen.getByRole("button", { name: /retry resolving comment/i }))

    await waitFor(() => {
      expect(onPublished).toHaveBeenCalledWith(expect.objectContaining({ resolved: true }))
    })
    expect(onClose).toHaveBeenCalled()
  })

  it("recovers from partial failure when cloud upload fails (retries ONLY cloud upload without re-posting to GitHub)", async () => {
    const user = userEvent.setup()
    const base = createMockCore({ scenario: "self", latencyMs: 0 })
    const prId = "acme-meatfirewall-1"
    const view = await base.call("prs.get", { prId })
    const { client, calls } = createInterceptingCore(base)

    let cloudAttempt = 0
    const onCloudUpload = vi.fn(async () => {
      cloudAttempt++
      if (cloudAttempt === 1) {
        throw new AppError("network", "Cloud upload timed out.")
      }
    })
    const onPublished = vi.fn()
    const onClose = vi.fn()

    render(
      <CoreProvider client={client}>
        <SelfReviewPublishDialog
          open
          prId={prId}
          expectedHeadSha={view.details!.headSha}
          cloudSignedIn
          onCloudUpload={onCloudUpload}
          onClose={onClose}
          onPublished={onPublished}
        />
      </CoreProvider>,
    )

    await screen.findByText(/upload context for your colleagues/i)
    await user.click(screen.getByRole("checkbox", { name: /also store full context in meatfirewall cloud/i }))
    await user.click(screen.getByRole("button", { name: /^upload context$/i }))

    expect(await screen.findByTestId("partial-failure-recovery")).toBeTruthy()
    expect(screen.getByText(/context comment posted to github/i)).toBeTruthy()
    expect(screen.getByText(/meatfirewall cloud upload failed/i)).toBeTruthy()
    expect(screen.getByText(/cloud upload timed out/i)).toBeTruthy()

    const contextCallsBeforeRetry = calls.filter((c) => c.method === "submit.context").length
    expect(contextCallsBeforeRetry).toBe(1)

    // Retry ONLY cloud upload
    await user.click(screen.getByRole("button", { name: /retry cloud upload/i }))

    await waitFor(() => {
      expect(onCloudUpload).toHaveBeenCalledTimes(2)
      expect(onPublished).toHaveBeenCalledTimes(1)
    })
    // GitHub submit.context was NOT called a second time
    expect(calls.filter((c) => c.method === "submit.context")).toHaveLength(1)
    expect(onClose).toHaveBeenCalled()
  })

  it("SubmitDialog routes self-review CONTEXT plan to SelfReviewPublishDialog", async () => {
    const base = createMockCore({ scenario: "self", latencyMs: 0 })

    render(
      <CoreProvider client={base}>
        <SubmitDialog open prId="acme-meatfirewall-1" onClose={vi.fn()} />
      </CoreProvider>,
    )

    expect(await screen.findByText(/upload context for your colleagues/i)).toBeTruthy()
  })
})
