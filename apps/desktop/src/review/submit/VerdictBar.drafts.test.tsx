import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AppError, type CoreClient, type FileRow } from "@meatfirewall/shared"
import { CoreProvider } from "../../bridge"
import { createMockCore } from "../../bridge/mock"
import { VerdictBar, submitDrafts } from "./index"

afterEach(() => {
  cleanup()
  for (const path of ["a.ts", "b.ts"]) submitDrafts.remove(`changes:p:${path}`)
})

const F = (path: string, o: Partial<FileRow> = {}): FileRow => ({
  path,
  previousPath: null,
  status: "modified",
  additions: 2,
  deletions: 1,
  hasDiff: true,
  sessionCount: 1,
  large: false,
  pureRename: false,
  lowTouch: false,
  lowTouchReason: null,
  diffHash: "h",
  reviewed: false,
  verdict: null,
  verdictStale: false,
  progress: null,
  ...o,
})

function held() {
  let settle!: { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  const core = {
    call: () =>
      new Promise((resolve, reject) => {
        settle = { resolve, reject }
      }),
    on: () => () => {},
    setConnectionKey: async () => {},
  } as unknown as CoreClient
  return { core, resolve: (v: unknown) => act(async () => settle.resolve(v)), reject: (e: unknown) => act(async () => settle.reject(e)) }
}

function setup(core: CoreClient = createMockCore({ latencyMs: 0 }), props: object = {}) {
  const ui = (f: FileRow, extra: object = {}) => (
    <CoreProvider client={core}>
      <VerdictBar prId="p" file={f} diffHash="h" {...props} {...extra} />
    </CoreProvider>
  )
  const view = render(ui(F("a.ts")))
  return { show: (f: FileRow, extra?: object) => view.rerender(ui(f, extra)), ...view }
}

const open = async (name: string | RegExp = "Request changes") => userEvent.click(screen.getByRole("button", { name }))
const field = () => screen.getByRole("textbox") as HTMLTextAreaElement

describe("change notes and focus", () => {
  it("keeps the note through Esc, Cancel and a file change, and gives focus back to the opener", async () => {
    const { show, unmount } = setup()
    await open()
    await userEvent.type(field(), "a long note")
    await userEvent.keyboard("{Escape}")
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Request changes" }))

    await open()
    expect(field().value).toBe("a long note")
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Request changes" }))

    show(F("b.ts"))
    expect(screen.queryByRole("textbox")).toBeNull()
    await open()
    expect(field().value).toBe("")
    await userEvent.type(field(), "other")
    show(F("a.ts"))
    expect(screen.queryByRole("textbox")).toBeNull()
    await open()
    expect(field().value).toBe("a long note")

    // Even a new mount of the whole bar keeps it.
    unmount()
    setup()
    await open()
    expect(field().value).toBe("a long note")
  })

  it("returns focus to Edit when Edit opened the composer", async () => {
    setup()
    cleanup()
    const verdict = { verdict: "changes" as const, at: 1, diffHash: "h", note: "old" }
    const view = setup()
    view.show(F("a.ts", { verdict }))
    await open("Edit")
    await userEvent.keyboard("{Escape}")
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit" }))
  })

  it("does not show a late failure under another file, and shows it on return", async () => {
    const server = held()
    const { show } = setup(server.core)
    await open()
    await userEvent.type(field(), "note for a{Enter}")
    show(F("b.ts"))
    await server.reject(new AppError("internal", "saving a failed"))
    expect(screen.queryByText("saving a failed")).toBeNull()
    expect((screen.getByRole("button", { name: "Request changes" }) as HTMLButtonElement).disabled).toBe(false)
    show(F("a.ts"))
    expect(screen.getByText("saving a failed")).toBeTruthy()
    await open()
    expect(field().value).toBe("note for a")
  })

  it("a late success leaves the other file's composer and draft alone", async () => {
    const server = held()
    const onVerdictChanged = vi.fn()
    const { show } = setup(server.core, { onVerdictChanged })
    await open()
    await userEvent.type(field(), "note for a{Enter}")
    show(F("b.ts"))
    await open()
    await userEvent.type(field(), "typing on b")
    await server.resolve({ verdict: { verdict: "changes", at: 1, diffHash: "h" } })
    expect(field().value).toBe("typing on b")
    expect(onVerdictChanged).not.toHaveBeenCalled()
    expect(submitDrafts.get("changes:p:a.ts")).toBeUndefined()
  })

  it("shows the same words that assistive tech hears", () => {
    setup()
    const button = screen.getByRole("button", { name: "Request changes" })
    expect(button.textContent).toBe("Request changes")
  })
})
