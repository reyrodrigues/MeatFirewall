import { expect, test } from "@playwright/test"

test("colleagues' reviews are imported in the settings, and new briefs say what they might say", async ({ page }) => {
  const shot = async (name: string) => void (process.env.SHOTS && (await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })))
  await page.goto("/?mock=default&latency=0#/settings/review")
  const list = page.getByRole("list", { name: "Repositories" })
  const row = list.getByRole("listitem").filter({ hasText: "Not imported" }).first()
  await expect(row).toBeVisible()
  const first = list.getByRole("listitem").first()
  await first.getByRole("button", { name: /^Import/ }).click()
  await expect(first.getByRole("status")).toHaveText("Reading from GitHub: 300 comments so far…")
  await expect(first.getByRole("button")).toHaveText("Importing")
  await list.scrollIntoViewIfNeeded()
  await shot("peers-reading")
  // Leaving the page does not lose it.
  await page.getByRole("button", { name: "General" }).click()
  await page.getByRole("button", { name: "Review", exact: true }).click()
  await expect(first.getByRole("status")).toContainText("214 comments")
  // The others, one by one: a list the person can choose from.
  for (let left = await list.getByRole("button", { name: /^Import/ }).count(); left > 0; left--) {
    await list
      .getByRole("button", { name: /^Import/ })
      .first()
      .click()
    await expect(list.getByRole("button", { name: /^Import/ })).toHaveCount(left - 1)
  }
  await expect(list).toContainText("214 comments by @mira, @jonas, @ada-l, @teo and 1 more, imported")
  await list.scrollIntoViewIfNeeded()
  await shot("peers-settings")

  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Re-brief every file" }).click()
  await page.getByRole("button", { name: "Re-brief all files" }).click()
  const said = page.getByRole("region", { name: "What colleagues might say" })
  await expect(said).toContainText("@mira might say")
  await said.getByRole("button", { name: /in the diff$/ }).click()
  await expect(page.locator(".app-diff[data-mark='concern'] .dline.hl").first()).toBeVisible()
  await said.scrollIntoViewIfNeeded()
  await shot("peers-brief")
})

test("an import that fails says why, on its row", async ({ page }) => {
  await page.goto("/?mock=offline&latency=0#/settings/review")
  const row = page.getByRole("list", { name: "Repositories" }).getByRole("listitem").first()
  await row.getByRole("button", { name: /^Import/ }).click()
  await expect(row.getByRole("alert")).toContainText("Could not import:")
  await expect(row.getByRole("button")).toHaveText("Try again")
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/peers-failed.png` })
})
