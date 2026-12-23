import { expect, test, type Page } from "@playwright/test"
import { KEY, startHost } from "./host.ts"

const URL = "https://github.com/cli/cli/pull/9000"
const chat = (page: Page) => page.getByRole("textbox", { name: /^Ask about/ })
const approve = (page: Page) => page.getByTestId("verdict-bar").getByRole("button", { name: /^(Approve|Re-approve)$/ })

test("from first run to the publish preview, and back after a restart of the window", async ({ page }) => {
  const host = await startHost()
  const problems: string[] = []
  page.on("pageerror", (e) => problems.push(e.message))
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()))
  try {
    await host.attach(page)
    await page.goto("/")

    // Connect a host, choose a model, finish.
    const setup = page.getByRole("dialog", { name: "First run" })
    await setup.getByText("Other endpoint").click()
    await setup.getByLabel("Base URL").fill(host.llm.url)
    await setup.getByLabel(/^API key/).fill(KEY)
    await setup.getByRole("button", { name: /Save & continue/ }).click()
    await setup.getByRole("radio", { name: /fake-1/ }).click()
    await setup.getByRole("button", { name: "Continue →" }).click()
    await setup.getByRole("button", { name: "Finish setup" }).click()
    await expect(setup).toBeHidden()
    expect((await host.call("connections.list")).connections).toHaveLength(1)
    expect([...host.keychain.values()]).toEqual([KEY])

    // Add a real pull request; its briefs start by themselves.
    await page.getByRole("button", { name: "Review a pull request by link" }).click()
    await page.keyboard.type(URL)
    await page.keyboard.press("Enter")
    await expect(approve(page)).toBeEnabled({ timeout: 30_000 })
    await expect(page.getByRole("heading", { name: "A change" })).toBeVisible({ timeout: 30_000 })
    const { prs } = await host.call("prs.list")
    const prId = prs[0].id
    await expect.poll(async () => (await host.call("briefs.get", { prId })).briefs.length).toBe(4)

    await chat(page).click()
    await page.keyboard.type("What is this for?")
    await page.keyboard.press("Enter")
    await expect(page.getByText("This is the answer from the model.")).toBeVisible()
    await expect(chat(page)).toBeFocused()

    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/real-review.png` })

    // Approve what is on screen until nothing is left; each verdict is for the diff shown.
    for (let left = 4; left > 0; left--) {
      await expect(page.getByTestId("verdict-bar")).toContainText(`Reviewed ${4 - left} of 4`)
      await approve(page).click()
    }
    await expect(page.getByTestId("verdict-bar")).toContainText("Reviewed 4 of 4")
    const { files } = await host.call("prs.get", { prId })
    for (const f of files) expect(f).toMatchObject({ verdict: { verdict: "approved", diffHash: f.diffHash }, verdictStale: false })

    // The preview is built, and nothing is sent.
    await page.getByRole("button", { name: "Submit review" }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByRole("button", { name: "Publish approval" })).toBeEnabled({ timeout: 30_000 })
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/real-submit.png` })
    await dialog.getByRole("button", { name: "Cancel" }).click()
    expect(host.calls.map((c) => c.method).filter((m) => ["submit.review", "submit.context", "submit.comment"].includes(m))).toEqual([])

    // A reload is what a relaunch looks like to the window.
    const paid = host.llm.prompts.length
    await page.reload()
    await expect(page.getByTestId("verdict-bar")).toContainText("Reviewed 4 of 4", { timeout: 30_000 })
    await expect(page.getByRole("heading", { name: "A change" })).toBeVisible()
    await page.waitForTimeout(1500)
    expect(host.llm.prompts.length).toBe(paid)

    expect(problems).toEqual([])
    expect(host.log()).not.toContain(KEY)
  } finally {
    await host.stop()
  }
})
