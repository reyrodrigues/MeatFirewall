import { screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, test } from "vitest"
import { PeerReviews } from "./PeerReviews.tsx"
import { createTestCore, renderWith } from "./testSupport.tsx"

test("a row says that it is being read from the click on, and what came of it", async () => {
  const core = createTestCore()
  let answer = () => {}
  const call = core.client.call.bind(core.client)
  const repo = { owner: "acme", repo: "api", comments: 0, people: [] as string[], at: null as number | null }
  core.client.call = (async (method: string, input: never) => {
    if (method === "peers.list") return { repos: [{ ...repo }] }
    if (method !== "peers.import") return call(method as never, input)
    await new Promise<void>((done) => (answer = done))
    Object.assign(repo, { comments: 1, people: ["mira"], at: Date.now() })
    return { repos: [{ ...repo }] }
  }) as typeof core.client.call
  renderWith(core.client, <PeerReviews />)
  await userEvent.click(await screen.findByRole("button", { name: "Import reviews of acme/api" }))
  expect(screen.getByRole("status").textContent).toBe("Reading from GitHub…")
  expect(screen.getByRole("button").textContent).toBe("Importing")
  answer()
  await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^1 comment by @mira, imported/))
  expect(screen.getByRole("status").dataset.state).toBe("done")
})
