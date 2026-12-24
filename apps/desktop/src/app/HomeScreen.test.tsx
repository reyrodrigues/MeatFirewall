import type { PRSummary } from "@meatfirewall/shared"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createRef } from "react"
import { afterEach, expect, test, vi } from "vitest"
import { CoreProvider } from "../bridge/index.tsx"
import { createMockCore } from "../bridge/mock/index.ts"
import { HomeScreen, type HomeScreenProps } from "./HomeScreen.tsx"

afterEach(cleanup)

const pr = (number: number, over: Partial<PRSummary> = {}): PRSummary => ({
  id: `o-r-${number}`,
  url: `https://github.com/o/r/pull/${number}`,
  owner: "o",
  repo: "r",
  number,
  title: `Change ${number}`,
  author: "dana",
  agent: "manual",
  sessionCount: 0,
  files: 10,
  additions: 1,
  deletions: 1,
  createdAt: number,
  role: null,
  ...over,
})

function home(prs: PRSummary[], over: Partial<HomeScreenProps> = {}) {
  const core = createMockCore({ scenario: "default", latencyMs: 0 })
  const props: HomeScreenProps = {
    prs,
    theirs: "known",
    introduce: false,
    onIntroduced: vi.fn(),
    hasModel: true,
    letters: true,
    autopilot: true,
    onChooseModel: vi.fn(),
    onOpenPr: vi.fn(),
    onOpenUrl: vi.fn(async () => {}),
    onKeepUrl: vi.fn(async () => "x"),
    onRemovePr: vi.fn(),
    searchRef: createRef(),
    ...over,
  }
  const ui = (next: PRSummary[]) => (
    <CoreProvider client={core}>
      <HomeScreen {...props} prs={next} />
    </CoreProvider>
  )
  const view = render(ui(prs))
  return { props, ...view, show: (next: PRSummary[]) => view.rerender(ui(next)) }
}
const region = (name: string) => screen.getByRole("region", { name })
const titles = (name: string) =>
  within(region(name))
    .getAllByRole("listitem")
    .map((li) => li.querySelector(".app-home__title")!.textContent)

test("what waits for the person is on top, a review someone asked for first, and also their own when it is assigned to them", () => {
  home([pr(1, { role: "author", waiting: "assigned" }), pr(2, { role: "author" }), pr(3), pr(4, { role: "assigned", waiting: "review" })])
  expect(titles("Assigned to you")).toEqual(["Change 4", "Change 1"])
  expect(region("Assigned to you").textContent).toContain("Review requested")
  expect(titles("Opened by you")).toEqual(["Change 2"])
  expect(titles("Others in your list")).toEqual(["Change 3"])
})

test("many that wait do not push the search away", () => {
  home(Array.from({ length: 9 }, (_, i) => pr(i, { role: "assigned", waiting: "review" })))
  expect(titles("Assigned to you")).toHaveLength(6)
  fireEvent.click(screen.getByRole("button", { name: "Show all 9" }))
  expect(titles("Assigned to you")).toHaveLength(9)
})

test("it says that nothing waits only when that is known", () => {
  const { unmount } = home([pr(1)], { theirs: "asking" })
  expect(region("Assigned to you").textContent).toContain("Looking for what is waiting for you")
  unmount()
  const failed = home([pr(1)], { theirs: "failed" })
  expect(region("Assigned to you").textContent).toContain("could not be read in full")
  failed.unmount()
  home([pr(1)])
  expect(region("Assigned to you").textContent).toContain("The smoker's empty")
})

test("a search leaves what waits where it is and says what matches there", async () => {
  home([pr(1, { role: "assigned", waiting: "review", title: "Retry uploads" }), pr(2), pr(3, { title: "Retry sooner" })])
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a pull request" }), { target: { value: "retry" } })
  expect(titles("Assigned to you")).toEqual(["Retry uploads"])
  expect(titles("Others in your list")).toEqual(["Retry sooner"])
  // From GitHub.
  await waitFor(() => expect(titles("Available to add")).toEqual(["Return 429 with a Retry-After header"]), { timeout: 2_000 })
  expect(screen.getByRole("search").textContent).toContain("1 above, in Assigned to you.")
})

test("one that cannot be added says why on its row, and can be tried again", async () => {
  const onKeepUrl = vi.fn(async () => Promise.reject(new Error("No such pull request")))
  home([pr(1)], { onKeepUrl })
  const add = await screen.findByRole("button", { name: "Add api #231 to your list" })
  fireEvent.click(add)
  expect((await screen.findByRole("alert")).textContent).toContain("It could not be added")
  expect((add as HTMLButtonElement).disabled).toBe(false)
})

test("the wall grows with the decisions, and only what was laid since the last look drops into place", () => {
  const laid = () => document.querySelectorAll('.app-home__wall [data-state="approved"]').length
  const fresh = () => document.querySelectorAll(".app-home__wall [data-fresh]").length
  const at = (decided: number, over = {}) => pr(70, { decided, ...over })
  let view = home([at(1)])
  expect([laid(), fresh()]).toEqual([1, 0])
  view.unmount()
  view = home([at(5)])
  expect([laid(), fresh()]).toEqual([4, 3])
  view.unmount()
  // Nearly done is not done.
  view = home([at(99, { files: 100 })])
  expect(laid()).toBe(7)
  view.unmount()
  home([at(0)])
  expect(laid()).toBe(0)
  expect(screen.getByText("Not started")).toBeTruthy()
})
