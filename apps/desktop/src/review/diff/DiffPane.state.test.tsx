import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ChunkProgress, CoreClient, EventName, FileRow } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { DiffPane, type DiffPaneProps } from "./DiffPane"
import { tokenizeCode } from "./parseDiff"

afterEach(cleanup)
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)))

const row = (path: string, extra: Partial<FileRow> = {}): FileRow => ({
  path, previousPath: null, status: "modified", additions: 900, deletions: 200, hasDiff: true, sessionCount: 0, large: true,
  pureRename: false, lowTouch: false, lowTouchReason: null, diffHash: "h", reviewed: false, verdict: null, verdictStale: false, progress: null, ...extra,
})

const DIFF = "@@ -1,3 +1,3 @@\n+one\n+two\n+three"
const chunks = [0, 1, 2].map((index) => ({ index, header: "@@", startLine: index + 1, endLine: index + 2, additions: 1, deletions: 0, ranges: [[index + 1, index + 2]] }))

/** Each file is large with three chunks; answers can be changed and held by hand. */
class Fake {
  calls: { method: string; input: any }[] = []
  hash: Record<string, string> = {}
  current: Record<string, number> = {}
  diff: string | null = DIFF
  large = true
  failBriefs = 0
  hold = new Set<string>()
  held: (() => void)[] = []
  private listeners = new Map<string, Set<(p: any) => void>>()

  progress(prId: string, path: string): ChunkProgress {
    return { current: this.current[`${prId}/${path}`] ?? 0, reviewed: [], total: 3 }
  }
  client: CoreClient = {
    call: (async (method: string, input: any) => {
      this.calls.push({ method, input })
      const id = `${input.prId}/${input.path}`
      // What the core knew when it was asked.
      const answer =
        method === "files.diff" ? { diff: this.diff, diffHash: this.hash[id] ?? "h1", large: this.large, chunks: this.large && this.diff ? chunks : [], progress: this.large ? this.progress(input.prId, input.path) : null }
        : method === "files.sessions" ? { sessions: [] }
        : method === "files.focus" ? ((this.current[id] = input.chunkIndex), { progress: this.progress(input.prId, input.path) })
        : { brief: { path: input.path, chunkIndex: input.chunkIndex, title: `brief ${input.path} ${input.chunkIndex}` } }
      if (this.hold.has(method)) await new Promise<void>((r) => this.held.push(r))
      if (method === "briefs.chunk" && this.failBriefs > 0) {
        this.failBriefs--
        throw new Error("The model host is down")
      }
      return answer
    }) as CoreClient["call"],
    on: (event: EventName, cb: (p: never) => void) => {
      const set = this.listeners.get(event) ?? new Set()
      this.listeners.set(event, set.add(cb as (p: any) => void))
      return () => void set.delete(cb as (p: any) => void)
    },
    setConnectionKey: async () => {},
  }
  emit(event: EventName, payload: object) {
    return act(async () => this.listeners.get(event)?.forEach((cb) => cb(payload)))
  }
  release() {
    this.hold.clear()
    return act(async () => this.held.splice(0).forEach((r) => r()))
  }
  of(method: string) {
    return this.calls.filter((c) => c.method === method)
  }
}

function show(fake: Fake, props: Partial<DiffPaneProps> = {}) {
  const tree = (p: Partial<DiffPaneProps>) => (
    <CoreProvider client={fake.client}><DiffPane prId="p1" file={row("a.ts")} {...p} /></CoreProvider>
  )
  const view = render(tree(props))
  return { ...view, change: (next: Partial<DiffPaneProps>) => view.rerender(tree(next)) }
}
const current = () => document.querySelector(".chunk-card.current")?.getAttribute("data-chunk-index")
const open = (n: number) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Chunk ${n}`) }))

describe("chunk position", () => {
  it("does not carry over to another PR with the same path", async () => {
    const fake = new Fake()
    const view = show(fake)
    await settle()
    open(3)
    await settle()
    view.change({ prId: "p2" })
    await settle()
    expect(current()).toBe("0")
  })

  it("yields to a new diff and to newer data from the core", async () => {
    const fake = new Fake()
    const view = show(fake)
    await settle()
    open(3)
    await settle()
    expect(current()).toBe("2")
    fake.current["p1/a.ts"] = 1
    await fake.emit("pr.updated", { prId: "p1" })
    await settle()
    expect(current()).toBe("1")
    open(3)
    await settle()
    fake.hash["p1/a.ts"] = "h2"
    fake.current["p1/a.ts"] = 0
    await fake.emit("pr.updated", { prId: "p1" })
    await settle()
    expect(current()).toBe("0")
    view.unmount()
  })

  it("is not moved, here or in the parent, by a late reply for another file", async () => {
    const fake = new Fake()
    const onChunkChange = vi.fn()
    const view = show(fake, { onChunkChange })
    await settle()
    fake.hold.add("files.focus")
    open(3)
    view.change({ file: row("b.ts"), onChunkChange })
    await settle()
    onChunkChange.mockClear()
    await fake.release()
    await settle()
    expect(current()).toBe("0")
    expect(onChunkChange).not.toHaveBeenCalled()
  })

  it("is reported with its path, from the starting chunk on, also when a parent controls it", async () => {
    const fake = new Fake()
    fake.current["p1/a.ts"] = 1
    const onChunkChange = vi.fn()
    const view = show(fake, { onChunkChange })
    await settle()
    expect(onChunkChange.mock.calls).toEqual([[1, fake.progress("p1", "a.ts"), "a.ts"]])
    view.change({ onChunkChange, activeChunkIndex: 1 })
    onChunkChange.mockClear()
    open(3)
    await settle()
    expect(onChunkChange.mock.calls[0]).toEqual([2, expect.anything(), "a.ts"])
  })
})

describe("a parent that sets the chunk", () => {
  it("does not get its own moves back, which could undo a newer one", async () => {
    const fake = new Fake()
    const onChunkChange = vi.fn()
    const view = show(fake, { onChunkChange, activeChunkIndex: 1 })
    await settle()
    view.change({ onChunkChange, activeChunkIndex: 2 })
    await settle()
    expect(current()).toBe("2")
    expect(onChunkChange).not.toHaveBeenCalled()
  })
})

describe("chunk brief", () => {
  it("still arrives after switching away and back while it was being written", async () => {
    const fake = new Fake()
    fake.hold.add("briefs.chunk")
    const onChunkBriefLoaded = vi.fn()
    const view = show(fake, { onChunkBriefLoaded })
    await settle()
    fake.large = false
    view.change({ file: row("small.ts", { large: false, additions: 1, deletions: 0 }), onChunkBriefLoaded })
    await settle()
    fake.large = true
    view.change({ onChunkBriefLoaded })
    await settle()
    await fake.release()
    await settle()
    expect(onChunkBriefLoaded).toHaveBeenCalledWith(0, expect.objectContaining({ title: "brief a.ts 0" }))
  })

  it("is asked for again when the diff changes", async () => {
    const fake = new Fake()
    show(fake)
    await settle()
    fake.hash["p1/a.ts"] = "h2"
    await fake.emit("pr.updated", { prId: "p1" })
    await settle()
    expect(fake.of("briefs.chunk")).toHaveLength(2)
  })

  it("shows a failure with a retry", async () => {
    const fake = new Fake()
    fake.failBriefs = 1
    const onChunkBriefLoaded = vi.fn()
    show(fake, { onChunkBriefLoaded })
    await settle()
    expect(screen.getByRole("alert").textContent).toContain("The model host is down")
    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    await settle()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(onChunkBriefLoaded).toHaveBeenCalledOnce()
  })
})

describe("files.sessions", () => {
  it("is asked again on pr.updated", async () => {
    const fake = new Fake()
    show(fake)
    await settle()
    await fake.emit("pr.updated", { prId: "p1" })
    await settle()
    expect(fake.of("files.sessions")).toHaveLength(2)
  })
})

describe("a file without a diff", () => {
  const url = "https://github.com/o/r/pull/1"
  const none = (extra: Partial<FileRow>) => {
    const fake = new Fake()
    fake.diff = null
    fake.large = false
    show(fake, { file: row("x.bin", { large: false, additions: 4, deletions: 1, hasDiff: false, ...extra }), prUrl: url })
    return fake
  }

  it("is not called binary without proof", async () => {
    none({})
    await settle()
    const state = screen.getByTestId("diff-binary-state")
    expect(state.textContent).toContain("GitHub gave no diff for this file")
    expect(state.textContent).not.toMatch(/binary/i)
    expect(screen.getByRole("link", { name: /View file on GitHub/ }).getAttribute("href")).toBe(`${url}/files`)
  })

  it("is called binary when the file row proves it", async () => {
    none({ additions: 0, deletions: 0, lowTouchReason: "Binary: there is no text to show." })
    await settle()
    expect(screen.getByTestId("diff-binary-state").textContent).toContain("Binary file")
  })

  it("is called binary when the diff says so", async () => {
    const fake = new Fake()
    fake.diff = "diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ"
    fake.large = false
    show(fake, { file: row("i.png", { large: false, additions: 0, deletions: 0 }), prUrl: url })
    await settle()
    expect(screen.getByTestId("diff-binary-state").textContent).toContain("Binary file")
  })

  it("is a move only when FileRow.pureRename says so", async () => {
    const fake = none({ status: "renamed", additions: 0, deletions: 0, previousPath: "y.bin" })
    await settle()
    expect(screen.queryByTestId("moved-file-view")).toBeNull()
    expect(fake.of("files.diff")).toHaveLength(1)
  })
})

describe("highlighting", () => {
  it("leaves very long lines plain, quickly", () => {
    const line = "/*".repeat(150_000)
    const start = performance.now()
    expect(tokenizeCode(line, "a.ts")).toEqual([{ kind: "plain", text: line }])
    expect(performance.now() - start).toBeLessThan(200)
    expect(tokenizeCode("const a = 1 /* c */", "a.ts").some((t) => t.kind === "c")).toBe(true)
  })
})
