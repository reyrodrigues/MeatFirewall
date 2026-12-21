import { cleanup, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, test } from "vitest"
import { DataPrivacySettings } from "./DataPrivacySettings.tsx"
import { createTestCore, fail, renderWith } from "./testSupport.tsx"

afterEach(cleanup)

describe("Data & Privacy, from data.usage and data.clearCaches", () => {
  test("shows the sizes, clears the caches and shows the new sizes", async () => {
    const core = createTestCore()
    renderWith(core.client, <DataPrivacySettings />)
    await screen.findByText("/Users/sam/.local/share/meatfirewall")
    // database + logs + legacy; the caches are inside the database
    expect(screen.getByText("5.00 MB total")).toBeTruthy()
    expect(screen.getByText("2.00 MB")).toBeTruthy()
    await userEvent.setup().click(screen.getByRole("button", { name: "Clear caches" }))
    await screen.findByText(/2\.00 MB freed/)
    await waitFor(() => expect(screen.getByText("0 B")).toBeTruthy())
  })

  test("says when the sizes cannot be read, and can ask again", async () => {
    const core = createTestCore()
    core.over["data.usage"] = fail("disk unreadable")
    renderWith(core.client, <DataPrivacySettings />)
    await screen.findByText("disk unreadable")
    delete core.over["data.usage"]
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }))
    await screen.findByText("5.00 MB total")
  })
})
