import { expect, test, type Page } from "@playwright/test"

/**
 * The pictures in the README, the manual and the website, from sample data. PICTURES=<folder> takes them as PNG.
 * docs/releasing.md says where they go.
 */
const dir = process.env.PICTURES
test.skip(!dir, "set PICTURES to take the pictures")
test.use({ viewport: { width: 1360, height: 850 }, deviceScaleFactor: 1.5 })

const settle = (page: Page) => page.waitForTimeout(600)
const take = async (page: Page, name: string) => {
  await settle(page)
  await page.screenshot({ path: `${dir}/${name}.png` })
}
async function open(page: Page, scenario: string, more = "") {
  await page.goto(`/?mock=${scenario}&latency=0${more}`)
  await expect(page.getByTestId("verdict-bar")).toBeVisible()
  await settle(page)
}
const file = (page: Page, name: RegExp) => page.getByRole("option", { name }).click()
const tab = (page: Page, name: RegExp) => page.getByRole("tab", { name }).click()

test("review", async ({ page }) => {
  await open(page, "default")
  await take(page, "review")
})

test("home and finding a pull request", async ({ page }) => {
  await open(page, "default")
  await page.getByRole("button", { name: "Your pull requests", exact: true }).click()
  await expect(page.getByRole("region", { name: "Available to add" }).getByRole("listitem")).toHaveCount(4)
  await take(page, "home")
})

test("full file", async ({ page }) => {
  await open(page, "third-party")
  await file(page, /src\/queue\.ts/)
  await page.getByRole("group", { name: "What to show of this file" }).getByRole("button", { name: "Full file" }).click()
  await expect(page.getByRole("region", { name: "Whole file src/queue.ts" })).toBeVisible()
  await take(page, "full-file")
})

test("suggestion", async ({ page }) => {
  await open(page, "third-party")
  await file(page, /src\/queue\.ts/)
  await page.locator(".dline").filter({ hasText: "const started = input.clock.now()" }).first().locator(".code").click()
  await page.keyboard.press("a")
  await page.getByRole("textbox", { name: /^Comment on line/ }).fill("This reads like a yes or no. It holds a time:")
  await page.getByRole("button", { name: "Suggest a change" }).click()
  await page.keyboard.type("  const startedAt = input.clock.now()")
  await page.locator(".mf-line-comment--draft").getByRole("button", { name: "Save" }).click()
  await expect(page.getByRole("group", { name: "Suggested change" })).toBeVisible()
  await take(page, "suggestion")
})

test("what colleagues might say", async ({ page }) => {
  await page.goto("/?mock=default&latency=0#/settings/review")
  const first = page.getByRole("list", { name: "Repositories" }).getByRole("listitem").first()
  await first.getByRole("button", { name: /^Import/ }).click()
  await expect(first.getByRole("status")).toContainText("214 comments")
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Re-brief every file" }).click()
  await page.getByRole("button", { name: "Re-brief all files" }).click()
  const said = page.getByRole("region", { name: "What colleagues might say" })
  await expect(said).toContainText("might say")
  await said.scrollIntoViewIfNeeded()
  await take(page, "colleagues-say")
})

test("list", async ({ page }) => {
  await open(page, "default")
  await page.getByRole("button", { name: "Select pull request" }).click()
  await take(page, "list")
})

test("chunks", async ({ page }) => {
  await open(page, "default")
  await file(page, /src\/chunks\.ts/)
  await take(page, "chunks")
})

test("chat", async ({ page }) => {
  await open(page, "default")
  await page.getByRole("textbox", { name: /^Ask about/ }).fill("What happens when the stored session is gone?")
  await page.keyboard.press("Enter")
  await tab(page, /^Chat/)
  await expect(page.getByText(/^Thought for/).last()).toBeVisible()
  await take(page, "chat")
})

test("comments", async ({ page }) => {
  await open(page, "default")
  await file(page, /src\/prereview\.ts/)
  await tab(page, /^Comments/)
  await page.getByText(/On the whole pull request/).click()
  await page
    .locator(".mf-line-comments__fold")
    .last()
    .evaluate((e) => e.scrollIntoView({ block: "start" }))
  await take(page, "comments")
})

test("description", async ({ page }) => {
  await open(page, "default")
  await page
    .getByRole("banner")
    .getByRole("button", { name: /Session-aware PR review/ })
    .click()
  await expect(page.getByRole("dialog", { name: "Session-aware PR review" })).toBeVisible()
  await take(page, "description")
})

test("colleague", async ({ page }) => {
  await open(page, "third-party")
  await file(page, /src\/queue\.ts/)
  await tab(page, /^Comments/)
  await take(page, "colleague")
})

test("no-context", async ({ page }) => {
  await open(page, "no-context")
  await page.getByRole("button", { name: "Read it" }).click()
  await take(page, "no-context")
})

test("upload", async ({ page }) => {
  await open(page, "self")
  // The flag moves on to another file, so the comment on a line goes first.
  await page.getByTestId("diff-file-header").click()
  await page.keyboard.press("a")
  await page.keyboard.type("Is the old id still needed after this?")
  await page.keyboard.press("Enter")
  await page.getByTestId("verdict-bar").getByRole("button", { name: /^Flag/ }).click()
  await page.getByRole("textbox", { name: /Note for colleagues/ }).fill("Second pair of eyes on the stale session case, please.")
  await page.getByRole("button", { name: "Save flag" }).click()
  await settle(page)
  await page.getByRole("button", { name: "Upload context" }).click()
  await expect(page.getByRole("dialog").getByRole("button", { name: "Preview" })).toBeVisible()
  await take(page, "upload")
})

test("search", async ({ page }) => {
  await open(page, "default")
  await page.keyboard.press("Meta+k")
  await page.keyboard.type("model")
  await take(page, "search")
})

test("voice", async ({ page }) => {
  await open(page, "default", "&mic=granted")
  await page.locator("body").press("Escape")
  await page.keyboard.down("v")
  await page.evaluate(() => (window as any).__mfVoice.begin("looks good"))
  await expect.poll(() => page.evaluate(() => (window as any).__mfVoice.running)).toBe(true)
  await page.keyboard.up("v")
  await expect(page.locator(".app-spoken")).toContainText("Mark src/reviewer.ts as checked?")
  await take(page, "voice")
})

test("models and hosts", async ({ page }) => {
  await open(page, "default")
  await page.keyboard.press("Meta+,")
  await page.getByRole("navigation", { name: "Settings sections" }).getByText("Models").first().click()
  await take(page, "models")
  await page.getByRole("button", { name: "Add a host" }).click()
  await take(page, "hosts")
})

test("setup", async ({ page }) => {
  await page.goto("/?mock=new&latency=0")
  await page.getByRole("main").getByRole("button", { name: "Connect GitHub or GitLab" }).click()
  await expect(page.getByRole("dialog", { name: "Setup" })).toContainText("Step 1 of 2")
  await take(page, "setup")
})
