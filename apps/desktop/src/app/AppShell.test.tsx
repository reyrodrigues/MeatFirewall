/** The assembled window against the mock core, with answers held back to force late arrivals. */
import type { CoreClient, Input, Method, Output } from "@meatfirewall/shared"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { superviseMock } from "../bridge/mockSupervisor.ts"
import { AppShell } from "./AppShell.tsx"

const PR = "acme-meatfirewall-1"
type Held = { method: Method; input: Record<string, unknown>; release(): void; fail(): void }

function setup(search = "?mock=default") {
  const mock = superviseMock(createMockCore({ search, latencyMs: 0 }), "?latency=0")
  const calls: { method: Method; input: any }[] = []
  const held: Held[] = []
  let holdIf: (method: Method, input: any) => boolean = () => false
  const client: CoreClient = {
    ...mock,
    async call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
      calls.push({ method, input })
      const result = await mock.call(method, input)
      if (!holdIf(method, input)) return result
      return new Promise((resolve, reject) =>
        held.push({ method, input: input, release: () => resolve(result), fail: () => reject(new Error("diff failed")) }),
      )
    },
  }
  const view = render(
    <StrictMode>
      <CoreProvider client={client}>
        <AppShell />
      </CoreProvider>
    </StrictMode>,
  )
  return {
    mock,
    calls,
    held,
    view,
    hold: (fn: typeof holdIf) => (holdIf = fn),
    release: async (match: (h: Held) => boolean) => {
      await act(async () => held.filter(match).forEach((h) => h.release()))
    },
    verdicts: () => calls.filter((c) => c.method === "verdicts.set").map((c) => c.input),
    hashOf: async (path: string, prId = PR) => (await mock.call("files.diff", { prId, path })).diffHash,
  }
}

const row = (path: string) => screen.getByRole("option", { name: new RegExp(path.replaceAll(".", "\\.")) })
const approve = () => screen.getByRole<HTMLButtonElement>("button", { name: /^(Re-approve|Approved?|Looks good)$/ })
const autopilot = () => screen.getByRole("region", { name: "Autopilot controls" })
const playing = () => within(autopilot()).queryByRole("button", { name: "Pause autopilot" }) !== null
const play = () => fireEvent.click(within(autopilot()).getByRole("button", { name: "Play autopilot" }))
const header = () => screen.getByTestId("diff-file-header").textContent
const ready = () => waitFor(() => expect(approve().disabled).toBe(false))

beforeEach(() => {
  localStorage.clear()
  window.location.hash = ""
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("the diff hash given to the verdict bar", () => {
  it("ignores answers that arrive after the reviewer has moved on", async () => {
    const s = setup()
    await ready()
    s.hold((m) => m === "files.diff")
    fireEvent.click(row("src/context.ts"))
    fireEvent.click(row("gui/state.ts"))
    await waitFor(() => expect(s.held.some((h) => h.input.path === "gui/state.ts")).toBe(true))
    expect(approve().disabled).toBe(true)
    // The older file answers last-but-first: it must not enable anything.
    await s.release((h) => h.input.path === "src/context.ts")
    expect(approve().disabled).toBe(true)
    await s.release((h) => h.input.path === "gui/state.ts")
    await ready()
    s.hold(() => false)
    fireEvent.click(approve())
    await waitFor(() => expect(s.verdicts()).toHaveLength(1))
    expect(s.verdicts()[0]).toMatchObject({ path: "gui/state.ts", diffHash: await s.hashOf("gui/state.ts") })
  })

  it("does not reuse a file's old hash when coming back before its diff has loaded", async () => {
    const s = setup()
    await ready()
    s.hold((m) => m === "files.diff")
    fireEvent.click(row("gui/state.ts"))
    fireEvent.click(row("src/reviewer.ts"))
    expect(approve().disabled).toBe(true)
  })

  it("is dropped when the diff can no longer be loaded", async () => {
    const s = setup()
    await ready()
    s.hold((m) => m === "files.diff")
    await act(async () => s.mock.pushCommit(PR, "src/reviewer.ts"))
    await waitFor(() => expect(s.held.length).toBeGreaterThan(0))
    // The old diff is still on screen, with its own hash.
    expect(approve().disabled).toBe(false)
    await act(async () => s.held.forEach((h) => h.fail()))
    expect(await screen.findByTestId("diff-error-state")).toBeTruthy()
    expect(approve().disabled).toBe(true)
  })

  it("keeps PRs apart when switching quickly with late answers", async () => {
    const s = setup()
    await ready()
    const choose = async (name: RegExp) => {
      fireEvent.click(screen.getByRole("button", { name: "Select pull request" }))
      fireEvent.click(within(await screen.findByRole("dialog", { name: "Pull requests" })).getByRole("option", { name }))
    }
    s.hold((m, i) => (m === "prs.get" || m === "files.diff") && i.prId === "acme-worker-412")
    await choose(/^Handle retries acme\/worker #412/)
    await choose(/^Session-aware/)
    await ready()
    await s.release(() => true)
    expect(header()).toContain("src/reviewer.ts")
    s.hold(() => false)
    fireEvent.click(approve())
    await waitFor(() => expect(s.verdicts()).toHaveLength(1))
    expect(s.verdicts()[0]).toMatchObject({ prId: PR, path: "src/reviewer.ts", diffHash: await s.hashOf("src/reviewer.ts") })
  })

  it("moves on to the next undecided file after a verdict", async () => {
    setup()
    await ready()
    fireEvent.click(approve())
    await waitFor(() => expect(header()).toContain("src/prereview.ts"))
  })
})

describe("autopilot", () => {
  const started = async () => {
    const s = setup()
    await ready()
    play()
    expect(playing()).toBe(true)
    return s
  }

  it("stops when the person types in the filter, chat or PR URL, and stays stopped", async () => {
    await started()
    const filter = screen.getByRole("searchbox", { name: "Filter files" })
    act(() => filter.focus())
    expect(playing()).toBe(false)
    act(() => filter.blur())
    expect(playing()).toBe(false)
    play()
    act(() => screen.getByRole("textbox", { name: /Ask about/ }).focus())
    expect(playing()).toBe(false)
    expect(autopilot().textContent).toContain("Paused for the chat")
  })

  it("never moves the file while a change request is being written", async () => {
    await started()
    fireEvent.click(screen.getByRole("button", { name: /^(Request changes|Flag for colleagues)$/ }))
    const note = await screen.findByRole("textbox", { name: /Change request note|Note for colleagues/ })
    vi.useFakeTimers()
    await act(async () => void (await vi.advanceTimersByTimeAsync(20 * 60_000)))
    expect(header()).toContain("src/reviewer.ts")
    expect(note.isConnected).toBe(true)
  })

  it("pauses for settings and resumes when they close", { timeout: 30_000 }, async () => {
    await started()
    fireEvent.click(screen.getByRole("button", { name: "Settings" }))
    expect(await screen.findByRole("navigation", { name: "Settings sections" }, { timeout: 15_000 })).toBeTruthy()
    expect(playing()).toBe(false)
    fireEvent.click(screen.getByRole("button", { name: /Back to review/ }))
    await waitFor(() => expect(playing()).toBe(true))
  })

  it("walks on by itself when nobody is typing", { timeout: 60_000 }, async () => {
    await started()
    vi.useFakeTimers()
    // Restart the interval under the fake clock.
    fireEvent.click(within(autopilot()).getByRole("button", { name: "Pause autopilot" }))
    play()
    // In slices: the next step's timer starts from a render.
    for (let i = 0; i < 60 && header()?.includes("src/reviewer.ts"); i++) {
      await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)))
    }
    vi.useRealTimers()
    await waitFor(() => expect(header()).not.toContain("src/reviewer.ts"))
  })
})

describe("the core going away", () => {
  it("shows the stopped screen and recovers without unmounting what was typed", async () => {
    const s = setup()
    await ready()
    const chat = screen.getByRole<HTMLTextAreaElement>("textbox", { name: /Ask about/ })
    fireEvent.input(chat, { target: { value: "half a question" } })
    act(() => s.mock.crash())
    expect(screen.getByTestId("core-failed").textContent).toContain("keeps crashing")
    fireEvent.click(screen.getByRole("button", { name: "Restart" }))
    await waitFor(() => expect(screen.queryByTestId("core-failed")).toBeNull())
    expect(chat.isConnected).toBe(true)
    expect(chat.value).toBe("half a question")
    await ready()
  })

  it("says Reconnecting while it restarts by itself", async () => {
    const mock = superviseMock(createMockCore({ latencyMs: 0 }), "?latency=50")
    render(
      <CoreProvider client={mock}>
        <AppShell />
      </CoreProvider>,
    )
    await ready()
    let back!: Promise<void>
    act(() => {
      mock.crash()
      back = mock.recover()
    })
    expect(screen.getByText("Reconnecting…")).toBeTruthy()
    await act(() => back)
    expect(screen.queryByText("Reconnecting…")).toBeNull()
  })
})

describe("first run", () => {
  it("asks for a model and sends nothing to one", async () => {
    const s = setup("?mock=no-model")
    await ready()
    expect(screen.getByRole("button", { name: "Choose a model" })).toBeTruthy()
    expect(s.calls.some((c) => c.method === "briefs.start" || c.method === "chat.send")).toBe(false)
  })
})

describe("autopilot and composers", () => {
  const paused = () => autopilot().textContent?.includes("Paused for the chat")

  it("stays paused while the chat box holds text, even without focus, and on a draft restored by switching", async () => {
    setup()
    await ready()
    const chat = screen.getByRole<HTMLTextAreaElement>("textbox", { name: /Ask about/ })
    fireEvent.input(chat, { target: { value: "not sent yet" } })
    await waitFor(() => expect(paused()).toBe(true))
    play()
    expect(playing()).toBe(false)
    fireEvent.click(row("gui/state.ts"))
    await waitFor(() => expect(paused()).toBe(false))
    fireEvent.click(row("src/reviewer.ts"))
    await waitFor(() => expect(paused()).toBe(true))
  })

  it("pauses while the model picker is open", async () => {
    setup()
    await ready()
    play()
    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: /^Reviewer model:/ }))
    expect(screen.getByRole("dialog", { name: "Choose reviewer model" })).toBeTruthy()
    expect(playing()).toBe(false)
  })
})

describe("single-source PR & brief queries", () => {
  it("fetches prs.list, prs.get, and briefs.get once on mount and patches brief.updated without refetching briefs.get", async () => {
    const mock = superviseMock(createMockCore({ search: "?mock=default", latencyMs: 0 }), "?latency=0")
    const calls: Method[] = []
    const client: CoreClient = {
      ...mock,
      call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
        calls.push(method)
        return mock.call(method, input)
      },
    }
    render(
      <CoreProvider client={client}>
        <AppShell />
      </CoreProvider>,
    )
    await ready()

    const count = (m: Method) => calls.filter((c) => c === m).length
    expect(count("prs.list")).toBe(1)
    expect(count("prs.get")).toBe(1)
    expect(count("briefs.get")).toBe(1)

    act(() => {
      mock.emit("briefs.progress", { prId: PR, status: "running", done: 1, total: 7 })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(count("briefs.get")).toBe(1)
  })

  it("re-orders files live as brief.updated arrives and syncs authoritative server order on briefs.progress done", async () => {
    const base = superviseMock(createMockCore({ search: "?mock=default", latencyMs: 0 }), "?latency=0")
    const baseView = await base.call("prs.get", { prId: PR })
    const fileA = {
      ...baseView.files[0]!,
      path: "a.ts",
      additions: 5,
      deletions: 0,
      diffHash: "ha",
      lowTouch: false,
      pureRename: false,
      verdict: null,
      verdictStale: false,
      reviewed: false,
    }
    const fileB = {
      ...baseView.files[0]!,
      path: "b.ts",
      additions: 50,
      deletions: 0,
      diffHash: "hb",
      lowTouch: false,
      pureRename: false,
      verdict: null,
      verdictStale: false,
      reviewed: false,
    }
    const customView = {
      ...baseView,
      pr: { ...baseView.pr, autopilotPath: null },
      files: [fileA, fileB],
      order: ["a.ts", "b.ts"],
    }
    const briefA = {
      v: 2 as const,
      path: "a.ts",
      lowTouch: false,
      severity: 5,
      title: "High risk",
      what: "w",
      why: "y",
      intent: "matches" as const,
      concerns: [],
      steps: [],
      sessions: [],
      diffHash: "ha",
      origin: "local" as const,
      createdAt: 1,
    }
    const briefB = {
      v: 2 as const,
      path: "b.ts",
      lowTouch: false,
      severity: 1,
      title: "Trivial",
      what: "w",
      why: "y",
      intent: "matches" as const,
      concerns: [],
      steps: [],
      sessions: [],
      diffHash: "hb",
      origin: "local" as const,
      createdAt: 1,
    }
    let serverBriefs: (typeof briefA)[] = []
    let serverOrder = ["a.ts", "b.ts"]
    const calls: Method[] = []
    const client: CoreClient = {
      ...base,
      async call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
        calls.push(method)
        if (method === "prs.get") return customView as Output<M>
        if (method === "briefs.get") {
          return {
            status: serverBriefs.length ? "done" : "idle",
            done: serverBriefs.length,
            total: 2,
            error: null,
            briefs: serverBriefs,
            order: serverOrder,
          } as Output<M>
        }
        if (method === "files.diff") {
          const p = (input as { path: string }).path
          return { diff: "@@ -1 +1 @@\n+x", diffHash: p === "a.ts" ? "ha" : "hb", large: false, chunks: [], progress: null } as Output<M>
        }
        if (method === "files.sessions") return { sessions: [] } as Output<M>
        return base.call(method, input)
      },
    }

    render(
      <CoreProvider client={client}>
        <AppShell />
      </CoreProvider>,
    )
    const listbox = await screen.findByRole("listbox", { name: "Pull request files" })
    const paths = () =>
      within(listbox)
        .getAllByRole("option")
        .map((el) => el.getAttribute("data-file-path"))

    // Initially unbriefed: smaller file a.ts sits ahead of larger file b.ts.
    expect(paths()).toEqual(["a.ts", "b.ts"])
    const briefsBefore = calls.filter((c) => c === "briefs.get").length

    // Emit brief.updated: a.ts gets severity 5, b.ts gets severity 1 -> b.ts immediately re-orders ahead of a.ts without refetching briefs.get.
    act(() => {
      base.emit("brief.updated", { prId: PR, brief: briefA })
      base.emit("brief.updated", { prId: PR, brief: briefB })
    })
    await waitFor(() => expect(paths()).toEqual(["b.ts", "a.ts"]))
    expect(calls.filter((c) => c === "briefs.get")).toHaveLength(briefsBefore)

    // When briefing finishes (done), briefs.get runs once to sync authoritative server order.
    serverBriefs = [briefA, briefB]
    serverOrder = ["b.ts", "a.ts"]
    act(() => {
      base.emit("briefs.progress", { prId: PR, status: "done", done: 2, total: 2 })
    })
    await waitFor(() => expect(calls.filter((c) => c === "briefs.get")).toHaveLength(briefsBefore + 1))
    expect(paths()).toEqual(["b.ts", "a.ts"])
  })
})

describe("a coding agent as the reviewer model", () => {
  const useClaudeCode = async (s: ReturnType<typeof setup>) => {
    const { connection } = await s.mock.call("connections.save", { name: "Claude Code", kind: "cli", presetId: "claude-code", baseUrl: "" })
    await s.mock.call("settings.update", { patch: { reviewerModel: { connectionId: connection.id, modelId: "opus" } } })
    cleanup()
    render(
      <CoreProvider client={s.mock}>
        <AppShell />
      </CoreProvider>,
    )
    await ready()
    return connection
  }

  it("takes chat and voice away, and keeps verdicts and line comments", async () => {
    const s = setup()
    await ready()
    expect(document.querySelector(".mfc-input")).not.toBeNull()
    expect(screen.queryByRole("button", { name: "Hands-free" })).not.toBeNull()

    await useClaudeCode(s)
    await screen.findByText(/Claude Code only writes briefs, so chat and voice are off/)
    expect(document.querySelector(".mfc-input")).toBeNull()
    expect(screen.queryByRole("button", { name: "Hands-free" })).toBeNull()
    expect(screen.queryByRole("button", { name: /Dictate/ })).toBeNull()
    expect(screen.queryByText("What could break because of this?")).toBeNull()
    expect(approve().disabled).toBe(false)
    expect(screen.getByRole("tab", { name: /Comments/ })).toBeTruthy()
  })

  it("is refused by the core too", async () => {
    const s = setup()
    await ready()
    await useClaudeCode(s)
    await expect(s.mock.call("chat.send", { prId: PR, path: "src/context.ts", text: "Why?" })).rejects.toMatchObject({
      code: "invalid_input",
    })
  })
})
