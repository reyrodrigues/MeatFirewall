import { useState } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CoreClient } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { useBriefs } from "../brief/useBriefs"
import { LeftPane, type LeftPaneProps } from "./LeftPane"
import { CoreStoppedState } from "./States"
import { usePrData } from "./usePrData"

afterEach(cleanup)

function ConnectedLeftPane(props: Partial<LeftPaneProps>) {
  const [selectedPr, setSelectedPr] = useState<string | null>(props.selectedPrId ?? null)
  const [selectedFile, setSelectedFile] = useState<string | null>(props.selectedFilePath ?? null)
  const prData = usePrData(selectedPr, (next) => {
    setSelectedPr(next)
    props.onSelectPr?.(next)
  })
  const briefs = useBriefs(prData.prId)
  const order = briefs.state?.order.length ? briefs.state.order : (prData.view?.order ?? [])
  const files = prData.view?.files ?? []
  const filePath =
    (selectedFile && files.some((f) => f.path === selectedFile) ? selectedFile : null) ??
    (prData.view?.pr.autopilotPath && files.some((f) => f.path === prData.view!.pr.autopilotPath)
      ? prData.view.pr.autopilotPath
      : null) ??
    order[0] ??
    files[0]?.path ??
    null

  return (
    <LeftPane
      prs={prData.prs}
      prsLoading={prData.prsLoading}
      prsError={prData.prsError}
      selectedPrId={prData.prId}
      onSelectPr={(id) => {
        setSelectedPr(id)
        props.onSelectPr?.(id)
      }}
      prView={prData.view}
      prViewLoading={prData.viewLoading}
      prViewError={prData.viewError}
      briefs={briefs.state?.briefs}
      order={order}
      selectedFilePath={filePath}
      onSelectFile={(p) => {
        setSelectedFile(p)
        props.onSelectFile?.(p)
      }}
      refreshing={prData.refreshing}
      onAddPr={async (url) => {
        const id = await prData.addPr(url)
        setSelectedPr(id)
      }}
      onRefreshPr={async () => {
        await prData.refreshPr()
        await briefs.refetch()
      }}
      onClosePr={async (id) => {
        const next = await prData.closePr(id)
        if (id === prData.prId) setSelectedPr(next)
      }}
      onRetryList={() => void prData.refetchList()}
      onRetryView={() => void prData.refetchView()}
      onOpenSettings={props.onOpenSettings}
    />
  )
}

function renderLeftPane(client: CoreClient, props: Partial<LeftPaneProps> = {}) {
  return render(
    <CoreProvider client={client}>
      <ConnectedLeftPane {...props} />
    </CoreProvider>,
  )
}

describe("LeftPane (WP 2A)", () => {
  it("lists a pull request without context by importance, and folds away what the model found nothing in", async () => {
    render(<CoreProvider client={createMockCore({ scenario: "no-context", latencyMs: 0 })}><ConnectedLeftPane /></CoreProvider>)
    expect(await screen.findByText("Most important first")).toBeTruthy()
    const paths = () => screen.getAllByRole("option").map((o) => o.getAttribute("data-file-path"))
    expect(paths()).toEqual(["src/queue.ts", "src/retry.ts", "src/retry.test.ts"])
    const group = within(screen.getByTestId("low-touch-group"))
    fireEvent.click(group.getByRole("button"))
    expect(group.getByRole("option").textContent).toContain("README.mdOnly rewraps the text, says your model")
  })

  it("renders files ordered by reviewOrder (least severe first, low-touch last), real counts, the file without a session, Severity 3 Moderate, autopilot pointer, and stale verdict", async () => {
    const mock = createMockCore({ latencyMs: 0 })
    renderLeftPane(mock)

    // Wait for MAIN_PR to load
    await screen.findByText("scripts/simulate-hook.mjs")

    // Real counts, each in one place: MAIN_PR has 10 files, 7 of them to review.
    expect(screen.getByRole("button", { name: "Select pull request" }).textContent).toContain("10 files")
    expect(screen.getByText("7 to review")).toBeTruthy()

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
    expect(within(prereviewRow).getByText("Changed since you decided")).toBeTruthy()

    // The one file nobody recorded a session for says so
    const stateRow = options.find((el) => el.getAttribute("data-file-path") === "gui/state.ts")!
    expect(within(stateRow).getByText("No agent session")).toBeTruthy()

    // A file with recorded sessions says so in its header, not in every row.
    expect(within(reviewerRow).queryByText(/session/)).toBeNull()

    // Large file chunk progress indicator on src/chunks.ts
    const chunksRow = options.find((el) => el.getAttribute("data-file-path") === "src/chunks.ts")!
    expect(within(chunksRow).getByText("3/8")).toBeTruthy()

    // Low-touch and moved groups sit at the bottom
    expect(screen.getByTestId("moved-files-group").textContent).toContain("Moved without changes")
    expect(screen.getByTestId("moved-files-group").textContent).toContain("(1)")
    expect(screen.getByTestId("low-touch-group").textContent).toContain("No review needed")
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
      expect(within(detectRow).getByText("Changed since you decided")).toBeTruthy()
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

    // Switch to third-party PR (acme-worker-412 by @dana)
    await user.click(within(dialog).getByRole("option", { name: /Handle retries/i }))

    await screen.findByText("src/retry.ts")
    expect(screen.getByRole("button", { name: "Select pull request" }).textContent).toContain("by @dana")
    expect(screen.getByText(/Using @dana's review context/i).parentElement!.textContent).toMatch(/3 briefs and 1 agent session, posted \d+ \w+/)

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

    const trigger = screen.getByRole("button", { name: "Select pull request" })
    await waitFor(() => expect(trigger.textContent).toContain("#42"))

    // Close the newly added PR
    await user.click(screen.getByRole("button", { name: "Select pull request" }))
    await user.click(screen.getByRole("button", { name: "Remove demo #42 from the list" }))
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Remove demo #42 from the list" })).toBeNull()
      expect(screen.getByRole("button", { name: "Select pull request" }).textContent).not.toContain("#42")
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
    const mock = createMockCore({ scenario: "empty", latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText(/No pull requests yet/)
  })

  it("renders Offline banner while keeping cached files visible (§6 #7, §7.2)", async () => {
    const mock = createMockCore({ scenario: "offline", latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("Offline")
    expect(screen.getByText("src/reviewer.ts")).toBeTruthy()
  })

  it("renders gh signed-out state in error scenario (§7.2)", async () => {
    const onOpenSettings = vi.fn()
    const mock = createMockCore({ scenario: "error", ghMissing: false, latencyMs: 0 })
    renderLeftPane(mock, { onOpenSettings })

    await screen.findByText("GitHub CLI is signed out")
    expect(screen.getByText("gh auth login")).toBeTruthy()
    // The code is for bug reports, not for reading.
    expect(document.querySelector("[data-code=gh_unauthenticated], [data-state=gh_unauthenticated]")).toBeTruthy()
    expect(screen.queryByText("gh_unauthenticated")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /Settings$/ }))
    expect(onOpenSettings).toHaveBeenCalledWith("account")
  })

  it("renders gh missing state when ghMissing is true (§7.2)", async () => {
    const mock = createMockCore({ scenario: "error", ghMissing: true, latencyMs: 0 })
    renderLeftPane(mock)

    await screen.findByText("GitHub CLI not found")
    expect(screen.getByText(/set its path in Settings/)).toBeTruthy()
  })

  it("renders Core stopped state with Restart and Open logs actions (§4.1, §7.2)", async () => {
    const user = userEvent.setup()
    const onRestartCore = vi.fn()
    const onOpenLogs = vi.fn()
    render(
      <CoreStoppedState
        message="Process exited with code 137"
        onRestart={onRestartCore}
        onOpenLogs={onOpenLogs}
      />,
    )

    expect(screen.getByText("The review engine stopped")).toBeTruthy()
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
