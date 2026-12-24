import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AppError, type CoreClient, type Input, type Method } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore, type MockCore } from "../../bridge/mock"
import type { CoreStatus } from "../../bridge/status"
import { SubmitDialog, submitDrafts, type SubmitDialogProps } from "./index"

const SELF = "acme-meatfirewall-1"
const OTHER = "acme-worker-412"

afterEach(() => {
  cleanup()
  for (const id of [SELF, OTHER]) {
    submitDrafts.remove(`submit-summary:${id}`)
    submitDrafts.remove(`context-note:${id}`)
  }
})

/** The mock core with every call recorded, per-method hooks, and a supervisor the test drives. */
function wrap(base: MockCore) {
  const calls: Array<{ method: Method; input: any }> = []
  const hooks: Partial<Record<Method, (input: any, real: () => Promise<any>) => Promise<any>>> = {}
  let status: CoreStatus = { state: "running", version: null, home: null, restarts: 0, error: null }
  const watchers = new Set<(s: CoreStatus) => void>()
  const client = {
    call: ((method: Method, input: Input<Method>) => {
      calls.push({ method, input })
      const real = () => base.call(method, input)
      return hooks[method]?.(input, real) ?? real()
    }) as CoreClient["call"],
    on: base.on.bind(base),
    setConnectionKey: base.setConnectionKey.bind(base),
    peekStatus: () => status,
    watchStatus(cb: (s: CoreStatus) => void) {
      watchers.add(cb)
      cb(status)
      return () => void watchers.delete(cb)
    },
    restartCore: async () => {},
    openLogs: async () => {},
  }
  const setState = (state: CoreStatus["state"]) =>
    act(async () => {
      status = { ...status, state }
      for (const cb of [...watchers]) cb(status)
    })
  const sent = (method: Method) => calls.filter((c) => c.method === method)
  return { client, hooks, sent, calls, base, setState }
}

async function approveAll(base: MockCore, prId: string) {
  const view = await base.call("prs.get", { prId })
  for (const f of view.files)
    if (!f.lowTouch) await base.call("verdicts.set", { prId, path: f.path, diffHash: f.diffHash, verdict: "approved" })
}

async function open(prId: string, core: ReturnType<typeof wrap>, props: Partial<SubmitDialogProps> = {}) {
  const onClose = vi.fn()
  const onReviewPublished = vi.fn()
  const onContextPublished = vi.fn()
  render(
    <CoreProvider client={core.client}>
      <SubmitDialog
        open
        prId={prId}
        onClose={onClose}
        onReviewPublished={onReviewPublished}
        onContextPublished={onContextPublished}
        {...props}
      />
    </CoreProvider>,
  )
  return { onClose, onReviewPublished, onContextPublished }
}

const publishButton = () =>
  screen.findByRole("button", {
    name: /^(Publish (approval|change requests|comment review)|Upload context|Update context)$/,
  }) as Promise<HTMLButtonElement>
const ready = async () => {
  const button = await publishButton()
  await waitFor(() => expect(button.disabled).toBe(false))
  return button
}
const preview = async () => userEvent.click(await screen.findByRole("button", { name: "Preview" }))

const KINDS = [
  ["normal", OTHER, "third-party" as const, "submit.review" as const, "submit.plan" as const],
  ["self", SELF, "self" as const, "submit.context" as const, "submit.contextPreview" as const],
] as const

async function kind(prId: string, scenario: "self" | "third-party") {
  const base = createMockCore({ scenario, latencyMs: 0 })
  if (scenario === "third-party") await approveAll(base, prId)
  return wrap(base)
}

describe("only what was shown is published", () => {
  it("self review: sends the previewed hash, and a changed comment needs a second click", async () => {
    const core = await kind(SELF, "self")
    let extra = ""
    core.hooks["submit.contextPreview"] = async (_i, real) => {
      const r = await real()
      return extra ? { ...r, body: r.body + extra, previewHash: `new-${r.previewHash}` } : r
    }
    core.hooks["submit.context"] = async (input, real) => {
      if (extra && !input.previewHash.startsWith("new-")) throw new AppError("conflict", "The comment differs from the preview.")
      return extra ? { url: "https://github.com/a/b/pull/1#c", resolved: true, updated: false, chars: 1, posted: 0 } : real()
    }
    const ui = await open(SELF, core)
    await preview()
    const button = await ready()
    const shown = core.sent("submit.contextPreview").length
    const first = screen.getByTestId("context-preview-body").textContent

    extra = "\nNEW PROMPT NEVER SHOWN"
    await userEvent.click(button)
    expect(core.sent("submit.context")[0]!.input.previewHash).not.toMatch(/^new-/)
    // Nothing was fetched between the click and sending: what was shown is what was sent.
    const methods = core.calls.map((c) => c.method)
    expect(methods.slice(0, methods.indexOf("submit.context")).filter((m) => m === "submit.contextPreview")).toHaveLength(shown)

    const notice = await screen.findByTestId("publish-conflict")
    expect(notice.textContent).toContain("The comment differs from the preview.")
    expect(notice.textContent).toContain("NEW PROMPT NEVER SHOWN")
    expect(screen.getByTestId("context-preview-body").textContent).toBe(`${first}${extra}`)
    expect(ui.onContextPublished).not.toHaveBeenCalled()
    expect(ui.onClose).not.toHaveBeenCalled()

    await userEvent.click(await ready())
    await waitFor(() => expect(ui.onContextPublished).toHaveBeenCalled())
    expect(core.sent("submit.context")[1]!.input.previewHash).toMatch(/^new-/)
  })

  it("self review: Publish is off while the preview is behind the typing, which refreshes it", async () => {
    const core = await kind(SELF, "self")
    await open(SELF, core)
    await preview()
    await ready()
    await userEvent.type(screen.getByLabelText("Context publish summary"), "Hello reviewer")
    expect((await publishButton()).disabled).toBe(true)
    await waitFor(() => expect(screen.getByTestId("context-preview-body").textContent).toContain("Hello reviewer"), { timeout: 3000 })
    await userEvent.click(await ready())
    await waitFor(() => expect(core.sent("submit.context")[0]!.input.note).toBe("Hello reviewer"))
  })

  it("normal review: sends the planHash on screen, and says what changed before a second click", async () => {
    const core = await kind(OTHER, "third-party")
    const ui = await open(OTHER, core)
    const button = await ready()
    const view = await core.base.call("prs.get", { prId: OTHER })
    const file = view.files.find((f) => !f.lowTouch)!
    await core.base.call("verdicts.set", {
      prId: OTHER,
      path: file.path,
      diffHash: file.diffHash,
      verdict: "changes",
      note: "added after you looked",
    })
    const plans = core.sent("submit.plan").length

    await userEvent.click(button)
    expect(core.sent("submit.review")).toHaveLength(1)
    const notice = await screen.findByTestId("publish-conflict")
    expect(notice.textContent).toContain(file.path)
    expect(notice.textContent).toMatch(/change request added/i)
    expect(core.sent("submit.plan").length).toBeGreaterThan(plans)
    expect(screen.getByText("added after you looked")).toBeTruthy()
    expect(ui.onReviewPublished).not.toHaveBeenCalled()
    expect(ui.onClose).not.toHaveBeenCalled()

    await userEvent.click(await ready())
    await waitFor(() => expect(ui.onReviewPublished).toHaveBeenCalled())
  })

  it("normal review: an open preview follows the summary, and Publish waits for it", async () => {
    const core = await kind(OTHER, "third-party")
    await open(OTHER, core)
    await ready()
    await preview()
    await userEvent.type(screen.getByLabelText("Review summary"), "BRAND NEW SUMMARY")
    expect((await publishButton()).disabled).toBe(true)
    await waitFor(() => expect(screen.getByTestId("normal-review-preview").textContent).toContain("BRAND NEW SUMMARY"), { timeout: 3000 })
    await userEvent.click(await ready())
    await waitFor(() => expect(core.sent("submit.review")[0]!.input.body).toContain("BRAND NEW SUMMARY"))
  })

  it("a duplicate is shown as the core words it and never closes as success", async () => {
    const core = await kind(OTHER, "third-party")
    core.hooks["submit.review"] = async () => {
      throw new AppError("conflict", "You already posted exactly this review on this commit. Change the summary to post another one.")
    }
    const ui = await open(OTHER, core)
    await userEvent.click(await ready())
    expect((await screen.findByTestId("publish-conflict")).textContent).toContain("You already posted exactly this review")
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(ui.onReviewPublished).not.toHaveBeenCalled()
    expect(ui.onClose).not.toHaveBeenCalled()
  })

  it("retrying the resolve only resolves", async () => {
    const core = await kind(SELF, "self")
    core.hooks["submit.context"] = async (_i, real) => ({ ...(await real()), resolved: false })
    const ui = await open(SELF, core)
    await userEvent.click(await ready())
    await screen.findByTestId("partial-failure-recovery")
    const before = core.calls.length
    await userEvent.click(screen.getByRole("button", { name: "Retry resolving comment" }))
    await waitFor(() => expect(ui.onContextPublished).toHaveBeenCalledWith(expect.objectContaining({ resolved: true })))
    expect(core.calls.slice(before).map((c) => c.method)).toEqual(["submit.resolveContext"])
  })

  it("retrying comments that did not reach their lines sends what was agreed to, and nothing else", async () => {
    const core = await kind(SELF, "self")
    let failing = true
    core.hooks["submit.context"] = async (_i, real) =>
      failing ? { ...(await real()), posted: 0, commentsError: "GitHub is slow." } : real()
    const ui = await open(SELF, core)
    await userEvent.click(await ready())
    expect((await screen.findByTestId("partial-failure-recovery")).textContent).toContain("GitHub is slow.")
    expect(ui.onContextPublished).not.toHaveBeenCalled()

    const preview = core.hooks["submit.contextPreview"]
    core.hooks["submit.contextPreview"] = async (_i, real) => ({ ...((await real()) as object), body: "different" })
    const sent = core.sent("submit.context").length
    await userEvent.click(screen.getByRole("button", { name: "Retry posting comments" }))
    expect(await screen.findByText(/Something changed since you agreed/)).toBeTruthy()
    expect(core.sent("submit.context")).toHaveLength(sent)

    if (preview) core.hooks["submit.contextPreview"] = preview
    else delete core.hooks["submit.contextPreview"]
    failing = false
    await userEvent.click(screen.getByRole("button", { name: "Retry posting comments" }))
    await waitFor(() => expect(ui.onContextPublished).toHaveBeenCalledTimes(1))
  })
})

describe("the commit on screen", () => {
  it.each(KINDS)(
    "%s review: a moved head refreshes, lists every changed file and publishes nothing",
    async (_n, prId, scenario, method) => {
      const core = await kind(prId, scenario)
      const before = await core.base.call("prs.get", { prId })
      const low = before.files.find((f) => f.lowTouch)!
      core.base.pushCommit(prId, low.path)
      await open(prId, core, { shownHeadSha: before.details!.headSha, shownFiles: before.files })

      expect(await screen.findByText(/nothing was published: new commits arrived/i)).toBeTruthy()
      await waitFor(() => expect(screen.getAllByText(low.path).length).toBeGreaterThan(0))
      expect(core.sent("prs.refresh").length).toBeGreaterThan(0)
      expect((await publishButton()).disabled).toBe(true)
      expect(core.sent(method)).toHaveLength(0)
    },
  )

  it("says so when it cannot tell which files changed", async () => {
    const core = await kind(OTHER, "third-party")
    await open(OTHER, core, { shownHeadSha: "0".repeat(40) })
    expect(await screen.findByText(/can't tell which files changed/i)).toBeTruthy()
  })
})

describe("closing", () => {
  it.each(KINDS)("%s review cannot be closed while publishing", async (_n, prId, scenario, method) => {
    const core = await kind(prId, scenario)
    let fail!: (e: unknown) => void
    core.hooks[method] = () => new Promise((_, reject) => (fail = reject))
    const ui = await open(prId, core)
    await userEvent.click(await ready())
    expect(screen.queryByRole("button", { name: "Close dialog" })).toBeNull()
    await userEvent.keyboard("{Escape}")
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true)
    expect(ui.onClose).not.toHaveBeenCalled()
    await act(async () => fail(new AppError("llm_unavailable", "GitHub said no")))
    expect(screen.getByText("GitHub said no")).toBeTruthy()
  })

  it("keeps the summary when the dialog is closed and reopened", async () => {
    const core = await kind(OTHER, "third-party")
    await open(OTHER, core)
    await userEvent.type(await screen.findByRole("textbox", { name: "Review summary" }), "half a thought")
    cleanup()
    await open(OTHER, core)
    expect(((await screen.findByRole("textbox", { name: "Review summary" })) as HTMLTextAreaElement).value).toBe("half a thought")
    await ready()
    expect(core.sent("submit.plan").at(-1)!.input.summary).toBe("half a thought")
  })
})

describe("the core restarting", () => {
  const MAYBE = "The review may have been posted; check the pull request before trying again"

  it.each(KINDS)("%s review: asks for what is shown again", async (_n, prId, scenario, _m, read) => {
    const core = await kind(prId, scenario)
    await open(prId, core)
    await ready()
    const before = core.sent(read).length
    await core.setState("restarting")
    await core.setState("running")
    await waitFor(() => expect(core.sent(read).length).toBe(before + 1))
  })

  it.each(KINDS)(
    "%s review: a publish cut off by the core dying ends as maybe posted, and is not repeated",
    async (_n, prId, scenario, method) => {
      const core = await kind(prId, scenario)
      let settle!: (v: unknown) => void
      core.hooks[method] = () => new Promise((resolve) => (settle = resolve))
      const ui = await open(prId, core)
      await userEvent.click(await ready())
      await core.setState("restarting")
      expect(await screen.findByText(MAYBE)).toBeTruthy()
      // Even an answer that still turns up is not taken for success.
      await act(async () =>
        settle(
          method === "submit.review" ? { ok: true } : { url: "https://x.test/1", resolved: true, updated: false, chars: 1, posted: 0 },
        ),
      )
      await core.setState("running")
      expect(screen.getByText(MAYBE)).toBeTruthy()
      expect(ui.onClose).not.toHaveBeenCalled()
      expect(ui.onReviewPublished).not.toHaveBeenCalled()
      expect(ui.onContextPublished).not.toHaveBeenCalled()
      expect(core.sent(method)).toHaveLength(1)
    },
  )

  it.each([
    ["internal", "The core stopped before answering"],
    ["timeout", "The core did not answer submit.review in time"],
  ] as const)("reads a %s rejection from a dead core the same way, whichever arrives first", async (code, message) => {
    const core = await kind(OTHER, "third-party")
    core.hooks["submit.review"] = async () => {
      throw new AppError(code, message)
    }
    const ui = await open(OTHER, core)
    await userEvent.click(await ready())
    expect(await screen.findByText(MAYBE)).toBeTruthy()
    expect(ui.onClose).not.toHaveBeenCalled()
  })
})
