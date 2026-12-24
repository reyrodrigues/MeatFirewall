import { expect, test, type Page } from "@playwright/test"

/** Selecting whole lines by their numbers, and comments on lines that the diff leaves out. */
const shot = async (page: Page, name: string) =>
  void (process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })))
const line = (page: Page, n: number) =>
  page
    .locator(".dline")
    .filter({ has: page.locator(".no", { hasText: new RegExp(`^${n}$`) }) })
    .first()
async function drag(page: Page, from: number, to: number, cell: string) {
  await line(page, from).hover()
  const [a, b] = [await line(page, from).locator(cell).last().boundingBox(), await line(page, to).boundingBox()]
  await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2)
  await page.mouse.down()
  await page.mouse.move(a!.x + 5, b!.y + b!.height / 2, { steps: 5 })
}
const selectedText = (page: Page) => page.evaluate(() => window.getSelection()!.toString())

test.beforeEach(async ({ page }) => {
  await page.goto("/?mock=third-party&latency=0")
  await page.getByRole("option", { name: /src\/queue\.ts/ }).click()
  await page.getByRole("button", { name: "Full file" }).click()
  await expect(page.getByRole("region", { name: "Whole file src/queue.ts" })).toBeVisible()
  await page.getByTestId("unified-diff-viewport").evaluate((el) => (el.scrollTop = 0))
  await expect(line(page, 10)).toBeVisible()
})

test("dragging over the numbers selects lines and no text", async ({ page }) => {
  await drag(page, 10, 14, ".no")
  await expect(page.locator(".dline.picked")).toHaveCount(5)
  await page.mouse.up()
  await expect(page.locator(".dline.picked")).toHaveCount(5)
  expect(await selectedText(page)).toBe("")
  await shot(page, "outside-picked")
  // Upwards from there with Shift, then one line alone.
  await line(page, 8)
    .locator(".no")
    .click({ modifiers: ["Shift"] })
  await expect(page.locator(".dline.picked")).toHaveCount(3)
  await line(page, 12).locator(".no").click()
  await expect(page.locator(".dline.picked")).toHaveCount(0)
  await expect(line(page, 12)).toHaveClass(/\bat\b/)
})

test("dragging past the edge scrolls on", async ({ page }) => {
  const view = page.getByTestId("unified-diff-viewport")
  const box = (await view.boundingBox())!
  await drag(page, 10, 14, ".no")
  await page.mouse.move(box.x + 40, box.y + box.height + 30)
  await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBeGreaterThan(200)
  await page.mouse.up()
  const at = await view.evaluate((el) => el.scrollTop)
  await page.waitForTimeout(150)
  expect(await view.evaluate((el) => el.scrollTop)).toBe(at)
})

test("a suggestion for lines outside the diff, from the + of the first one", async ({ page }) => {
  await drag(page, 10, 12, ".mf-pin--add")
  await page.mouse.up()
  const field = page.getByRole("textbox", { name: "Comment on lines 10 to 12" })
  await expect(field).toBeFocused()
  const draft = page.locator(".mf-line-comment--draft")
  await expect(draft).toContainText("Posted on line 30, the nearest in it")
  await page.getByRole("button", { name: "Suggest a change" }).click()
  await page.keyboard.type("better()")
  await shot(page, "outside-draft")
  await draft.getByRole("button", { name: "Save" }).click()
  const card = page.locator(".mf-line-comments > article").filter({ hasText: "Lines 10 to 12" })
  await expect(card.locator(".mf-suggestion__add")).toHaveText(["better()"])
  await expect(card).toContainText("Outside the diff")
  await expect(card).not.toContainText("changed since")
  await expect(line(page, 12).locator(".mf-pin")).toHaveAccessibleName(/^Comment \d+ on lines 10 to 12/)
  await shot(page, "outside-saved")

  // From the diff, its card leads to the line in the whole file.
  await page.getByRole("button", { name: "Diff", exact: true }).click()
  await expect(page.locator(".hunk-head").first()).toBeVisible()
  await card.getByRole("button", { name: "Lines 10 to 12" }).click()
  await expect(page.getByRole("region", { name: "Whole file src/queue.ts" })).toBeVisible()
  await expect(line(page, 12)).toBeInViewport()
})
