import { expect, test, type Page } from "@playwright/test"

/** More of the file around the diff, the whole file, and comments on several lines with a suggestion. */
const viewport = (page: Page) => page.getByTestId("unified-diff-viewport")
const shot = async (page: Page, name: string) =>
  void (process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })))

test.beforeEach(async ({ page }) => {
  await page.goto("/?mock=third-party&latency=0")
  await expect(page.getByTestId("verdict-bar")).toBeVisible()
  await page.getByRole("option", { name: /src\/queue\.ts/ }).click()
  await expect(viewport(page)).toBeVisible()
})

test("shows more lines above the change, then the whole file and back", async ({ page }) => {
  await page
    .getByRole("button", { name: /^Show 20 lines up from/ })
    .first()
    .click()
  await expect(viewport(page)).toContainText("not part of the diff")
  await shot(page, "around-more")
  const sw = page.getByRole("group", { name: "What to show of this file" })
  await sw.getByRole("button", { name: "Full file" }).click()
  await expect(page.getByRole("region", { name: "Whole file src/queue.ts" })).toBeVisible()
  await expect(page.locator(".dline.add").first()).toBeVisible()
  await expect(page.locator(".dline.del, .hunk-head")).toHaveCount(0)
  // Green also within the step being read.
  await expect(page.locator(".dline.add.hl").first()).toHaveCSS("background-color", "rgba(103, 192, 141, 0.17)")
  await shot(page, "around-full")
  await viewport(page).focus()
  await page.keyboard.press("f")
  await expect(page.locator(".hunk-head").first()).toBeVisible()
  await page.keyboard.press("e")
  await expect(viewport(page)).toContainText("not part of the diff")
})

test("a comment on several lines, with a change suggested", async ({ page }) => {
  const added = page.locator(".dline.add")
  await added.nth(0).locator(".code").click()
  await added
    .nth(2)
    .locator(".code")
    .click({ modifiers: ["Shift"] })
  await page.keyboard.press("a")
  const field = page.getByRole("textbox", { name: /^Comment on lines \d+ to \d+$/ })
  await expect(field).toBeFocused()
  await expect(page.locator(".dline.noted")).toHaveCount(3)
  await field.fill("Simpler:")
  await page.getByRole("button", { name: "Suggest a change" }).click()
  await page.keyboard.type("one()")
  // Within the code, Enter is a new line.
  await page.keyboard.press("Enter")
  await page.keyboard.type("two()")
  await expect(field).toHaveValue("Simpler:\n\n```suggestion\none()\ntwo()\n```")
  await page.locator(".mf-line-comment--draft").getByRole("button", { name: "Save" }).click()
  const card = page.locator(".mf-line-comments > article").filter({ hasText: "Simpler:" })
  await expect(card.getByRole("group", { name: "Suggested change" }).locator(".mf-suggestion__add")).toHaveText(["one()", "two()"])
  await expect(card.locator(".mf-suggestion__del")).toHaveCount(3)
  await shot(page, "around-suggestion")
})
