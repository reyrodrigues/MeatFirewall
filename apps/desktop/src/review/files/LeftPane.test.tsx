import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CoreClient } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { LeftPane, type LeftPaneProps } from "./LeftPane"

afterEach(cleanup)

function renderLeftPane(client: CoreClient, props: LeftPaneProps = {}) {
  return render(
    <CoreProvider client={client}>
      <LeftPane {...props} />
    </CoreProvider>,
  )
}

describe("LeftPane (WP 2A)", () => {
  it("renders files ordered by reviewOrder (least severe first, low-touch last), real counts, ◆N amber, Severity 3 Moderate, autopilot pointer, and stale verdict", async () => {
    const mock = createMockCore({ latencyMs: 0 })
    renderLeftPane(mock)

    // Wait for MAIN_PR to load
    await screen.findByText("scripts/simulate-hook.mjs")

    // Summary strip uses real data counts: MAIN_PR has 10 files total, 7 need review
    const summary = screen.getByTestId("file-summary-strip")
    expect(summary.textContent).toContain("10 files")
    expect(summary.textContent).toContain("7 need review")

    // Reviewed progress: 3 approved non-stale (simulate-hook, detect, context) out of 7; prereview is stale so not counted
    expect(screen.getByTestId("reviewed-progress").textContent).toBe("3 / 7")

    // Needs-review options order matches reviewOrder (least severe first: sev 1 -> 2 -> 3 -> 4)
    const listbox = screen.getByRole("listbox", { name: "Pull request files" })
    const options = within(listbox).getAllByRole("option")
    const paths = options.map((el) => el.getAttribute("data-file-path"))
    expect(paths).toEqual([
      "scripts/simulate-hook.mjs",
      "src/detect.ts",
      "src/context.ts",
      "src/reviewer.ts",
      "src/prereview.ts",
      "gui/state.ts",
      "src/chunks.ts",
    ])

    // Severity 3 uses "Moderate" (§7.1)
    const reviewerRow = options.find((el) => el.getAttribute("data-file-path") === "src/reviewer.ts")!
    expect(within(reviewerRow).getByLabelText("Severity 3 Moderate")).toBeTruthy()
    // Autopilot pointer indicator is on src/reviewer.ts
    expect(reviewerRow.getAttribute("data-autopilot")).toBe("true")
    expect(within(reviewerRow).getByLabelText("Autopilot position")).toBeTruthy()

    // Stale verdict indicator (§5.4) on src/prereview.ts
    const prereviewRow = options.find((el) => el.getAttribute("data-file-path") === "src/prereview.ts")!
    expect(prereviewRow.getAttribute("data-stale-verdict")).toBe("true")
    expect(within(prereviewRow).getByText("Changed since your verdict")).toBeTruthy()

    // ◆0 is ALWAYS amber (§7.1) on gui/state.ts
    const stateRow = options.find((el) => el.getAttribute("data-file-path") === "gui/state.ts")!
    const zeroBadge = within(stateRow).getByText("◆0")
    expect(zeroBadge.getAttribute("data-amber")).toBe("true")

    // Large file chunk progress indicator on src/chunks.ts
    const chunksRow = options.find((el) => el.getAttribute("data-file-path") === "src/chunks.ts")!
    expect(within(chunksRow).getByText("3/8")).toBeTruthy()

    // Low-touch and moved groups sit at the bottom
    expect(screen.getByTestId("moved-files-group").textContent).toContain("Moved without changes")
    expect(screen.getByTestId("moved-files-group").textContent).toContain("(1)")
    expect(screen.getByTestId("low-touch-group").textContent).toContain("Low-touch files")
    expect(screen.getByTestId("low-touch-group").textContent).toContain("(2)")
  })

  it("expands Moved without changes group showing old → new (§6 #9) and updates live on new commits (§5.4)", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ latencyMs: 0 })
    const onSelectFile = vi.fn()
    renderLeftPane(mock, { onSelectFile })

    await screen.findByText("src/reviewer.ts")

    // Expand Moved without changes
    const movedToggle = within(screen.getByTestId("moved-files-group")).getByRole("button", {
      name: /Moved without changes/i,
    })
    await user.click(movedToggle)

    expect(screen.getByText("src/paths.ts")).toBeTruthy()
    expect(screen.getByText("→")).toBeTruthy()
    expect(screen.getByText("src/shared/paths.ts")).toBeTruthy()

    // Clicking the moved file selects it
    await user.click(screen.getByRole("option", { name: /src\/shared\/paths\.ts/i }))
    expect(onSelectFile).toHaveBeenCalledWith("src/shared/paths.ts")

    // Push a commit that changes an already-approved file -> becomes stale live via pr.updated
    act(() => {
      mock.pushCommit("acme-meatfirewall-1", "src/detect.ts")
    })

    await waitFor(() => {
      const detectRow = screen.getByRole("option", { name: /src\/detect\.ts/i })
      expect(detectRow.getAttribute("data-stale-verdict")).toBe("true")
      expect(within(detectRow).getByText("Changed since your verdict")).toBeTruthy()
    })
  })

  it("filters files via ⌘F shortcut, matches previousPath on moves, and clears filter", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("src/reviewer.ts")

    const filterInput = screen.getByRole("searchbox", { name: "Filter files" })
    fireEvent.keyDown(window, { key: "f", metaKey: true })
    expect(document.activeElement).toBe(filterInput)

    // Filter by moved file's old path -> auto-expands moved group
    await user.type(filterInput, "src/paths.ts")
    expect(screen.getByText("src/shared/paths.ts")).toBeTruthy()
    expect(screen.queryByText("src/reviewer.ts")).toBeNull()

    // Non-matching filter shows empty filter message with Clear filter button
    await user.clear(filterInput)
    await user.type(filterInput, "does-not-exist-xyz")
    expect(screen.getByText(/No files match/i)).toBeTruthy()

    await user.click(screen.getByRole("button", { name: "Clear filter" }))
    expect(screen.getByText("src/reviewer.ts")).toBeTruthy()
  })

  it("supports PR picker popover, switching to third-party PR with imported context banner, Add PR (⌘N), and Remove", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("src/reviewer.ts")

    // Open PR picker popover
    await user.click(screen.getByRole("button", { name: "Select pull request" }))
    const dialog = screen.getByRole("dialog", { name: "Pull requests" })
    expect(within(dialog).getByText("Session-aware PR review")).toBeTruthy()
    expect(within(dialog).getByText("Handle retries")).toBeTruthy()

    // Session counts inside PR picker are always amber
    const badges = dialog.querySelectorAll(".mf-session-count")
    expect(badges.length).toBe(2)
    for (const b of badges) expect(b.getAttribute("data-amber")).toBe("true")

    // Switch to third-party PR (acme-worker-412 by @dana)
    await user.click(within(dialog).getByRole("option", { name: /Handle retries/i }))

    await screen.findByText("src/retry.ts")
    expect(screen.getByText("External PR")).toBeTruthy()
    expect(screen.getByText(/Using @dana's review context/i)).toBeTruthy()

    // Trigger ⌘N to open Add PR URL field
    fireEvent.keyDown(window, { key: "n", metaKey: true })
    const urlInput = await screen.findByLabelText("Pull request URL")

    // Invalid URL shows validation error
    await user.type(urlInput, "not-a-url")
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(await screen.findByRole("alert")).toBeTruthy()

    // Valid URL adds and selects the new PR
    await user.clear(urlInput)
    await user.type(urlInput, "https://github.com/acme/demo/pull/42")
    await user.click(screen.getByRole("button", { name: "Add" }))

    await screen.findByText(/demo #42/i)

    // Remove the newly added PR
    await user.click(screen.getByRole("button", { name: "Remove" }))
    await waitFor(() => {
      expect(screen.queryByText(/demo #42/i)).toBeNull()
    })
  })

  it("supports keyboard navigation across files with ArrowDown, ArrowUp, Home, and End", async () => {
    const mock = createMockCore({ latencyMs: 0 })
    const onSelectFile = vi.fn()
    renderLeftPane(mock, { onSelectFile })

    await screen.findByText("scripts/simulate-hook.mjs")

    const firstOption = screen.getByRole("option", { name: /scripts\/simulate-hook\.mjs/i })
    firstOption.focus()

    fireEvent.keyDown(firstOption, { key: "ArrowDown" })
    expect(onSelectFile).toHaveBeenLastCalledWith("src/detect.ts")

    const secondOption = screen.getByRole("option", { name: /src\/detect\.ts/i })
    fireEvent.keyDown(secondOption, { key: "End" })
    expect(onSelectFile).toHaveBeenLastCalledWith("src/chunks.ts")

    const lastOption = screen.getByRole("option", { name: /src\/chunks\.ts/i })
    fireEvent.keyDown(lastOption, { key: "Home" })
    expect(onSelectFile).toHaveBeenLastCalledWith("scripts/simulate-hook.mjs")
  })

  it("renders Empty PRs state when there are no PRs (§7.2)", async () => {
    const user = userEvent.setup()
    const mock = createMockCore({ scenario: "empty", latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("No pull requests yet")
    const emptyWrap = document.querySelector('[data-state="empty-prs"]')!
    await user.click(within(emptyWrap as HTMLElement).getByRole("button", { name: "Add PR" }))
    expect(await screen.findByLabelText("Pull request URL")).toBeTruthy()
  })

  it("renders Offline banner while keeping cached files visible (§6 #7, §7.2)", async () => {
    const mock = createMockCore({ scenario: "offline", latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("Offline · Cached data")
    expect(screen.getByText("src/reviewer.ts")).toBeTruthy()
  })

  it("renders gh signed-out state in error scenario (§7.2)", async () => {
    const onOpenSettings = vi.fn()
    const mock = createMockCore({ scenario: "error", ghMissing: false, latencyMs: 0 })
    renderLeftPane(mock, { onOpenSettings })

    await screen.findByText("GitHub CLI is signed out")
    expect(screen.getByText("gh_unauthenticated")).toBeTruthy()
  })

  it("renders gh missing state when ghMissing is true (§7.2)", async () => {
    const mock = createMockCore({ scenario: "error", ghMissing: true, latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("GitHub CLI (gh) not found")
    expect(screen.getByText("tool_missing")).toBeTruthy()
  })

  it("renders Core stopped state with Restart and Open logs actions (§4.1, §7.2)", async () => {
    const user = userEvent.setup()
    const onRestartCore = vi.fn()
    const onOpenLogs = vi.fn()
    const mock = createMockCore({ latencyMs: 0 })
    renderLeftPane(mock, {
      coreStopped: true,
      coreError: "Process exited with code 137",
      onRestartCore,
      onOpenLogs,
    })

    expect(screen.getByText("MeatFirewall core stopped")).toBeTruthy()
    expect(screen.getByText("Process exited with code 137")).toBeTruthy()

    await user.click(screen.getByRole("button", { name: "Restart" }))
    expect(onRestartCore).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole("button", { name: "Open logs" }))
    expect(onOpenLogs).toHaveBeenCalledTimes(1)
  })

  it("renders loading state while pull requests are fetching", () => {
    const neverClient: CoreClient = {
      call: () => new Promise(() => {}),
      on: () => () => {},
      setConnectionKey: async () => {},
    }
    renderLeftPane(neverClient)
    expect(screen.getByRole("status", { name: "Loading pull requests…" })).toBeTruthy()
  })
})
