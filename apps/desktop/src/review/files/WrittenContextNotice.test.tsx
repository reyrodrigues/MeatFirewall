import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, test } from "vitest"
import { WRITTEN_CONTEXT } from "../../bridge/mock/fixtures.ts"
import { WrittenContextNotice } from "./WrittenContextNotice.tsx"

afterEach(cleanup)

test("says where it comes from, and opens in full", async () => {
  render(<WrittenContextNotice context={WRITTEN_CONTEXT} described />)
  expect(screen.getByRole("status").textContent).toContain(
    "Your model worked it out from the description, 3 commits and the diff. 1 claim does not match the diff.",
  )
  await userEvent.click(screen.getByRole("button", { name: "Read it" }))
  const dialog = within(screen.getByRole("dialog"))
  expect(dialog.getByText(/The author has not confirmed it/)).toBeTruthy()
  expect(dialog.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
    "Claimed, but the diff says otherwise",
    "In the diff, but not mentioned",
    "Questions for the author",
    "Goals",
  ])
  expect(dialog.getByText("Stated in commit 4be1f02")).toBeTruthy()
  expect(dialog.getByText("Guessed from src/queue.ts")).toBeTruthy()
})

test("leaves out what there is none of", async () => {
  render(<WrittenContextNotice context={{ ...WRITTEN_CONTEXT, commits: 0, unsupported: [], unannounced: [], questions: [], goals: [] }} />)
  expect(screen.getByRole("status").textContent).not.toContain("match the diff")
  await userEvent.click(screen.getByRole("button", { name: "Read it" }))
  expect(screen.queryAllByRole("heading", { level: 3 })).toEqual([])
})

test("says whose model worked it out", () => {
  const { rerender } = render(<WrittenContextNotice context={{ ...WRITTEN_CONTEXT, sharedBy: "dana" }} />)
  expect(screen.getByRole("status").textContent).toContain("No context from the author@dana's model worked it out")
  rerender(<WrittenContextNotice context={{ ...WRITTEN_CONTEXT, sharedBy: "dana" }} fromAuthor />)
  expect(screen.getByRole("status").textContent).toContain("No agent session to go by")
})
