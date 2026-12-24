/** The home screen: what waits for the person, and finding a pull request to add. */
import { expect, test, type Page } from "@playwright/test"

const main = (page: Page) => page.getByRole("main", { name: "Your pull requests" })
const field = (page: Page) => page.getByRole("searchbox", { name: "Find a pull request" })
const group = (page: Page, name: string) => main(page).getByRole("region", { name })
const shot = async (page: Page, name: string) => {
  if (!process.env.SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` })
}
async function open(page: Page, mock = "default") {
  await page.goto(`/?mock=${mock}&latency=0`)
  await page.getByRole("button", { name: "Your pull requests", exact: true }).click()
  await expect(main(page)).toBeVisible()
}

test("finds one on GitHub and adds it without leaving the list", async ({ page }) => {
  await open(page)
  await expect(group(page, "Assigned to you")).toContainText("Review requested")
  await expect(group(page, "Available to add").getByRole("listitem")).toHaveCount(4)
  await shot(page, "home")

  await page.keyboard.press("Meta+n")
  await expect(field(page)).toBeFocused()
  const top = (await field(page).boundingBox())!.y
  await page.keyboard.type("retry")
  await expect(group(page, "Available to add").getByRole("listitem")).toHaveCount(1)
  await expect(group(page, "Opened by you")).toHaveCount(0)
  // What waits stays, so the field does not move under the hands.
  await expect(group(page, "Assigned to you").getByRole("listitem")).toHaveCount(1)
  expect((await field(page).boundingBox())!.y).toBe(top)
  await shot(page, "home-search")

  // Twice: Remove comes up in the same place, and must not get the second click.
  await main(page).getByRole("button", { name: "Add api #231 to your list" }).dblclick()
  await expect(group(page, "Others in your list")).toContainText("Return 429 with a Retry-After header")
  await expect(group(page, "Available to add")).toHaveCount(0)
  await expect(main(page).getByText("Added api #231 to your list.")).toBeVisible()
  await shot(page, "home-added")

  await field(page).focus()
  await page.keyboard.press("Escape")
  await expect(field(page)).toHaveValue("")
  await expect(group(page, "Opened by you")).toBeVisible()
  // Removed, it can be added again.
  await main(page).getByRole("button", { name: "Remove api #231 from the list" }).click()
  await expect(group(page, "Available to add")).toContainText("#231")
})

test("by keyboard: down through the rows and back to the field, Enter opens", async ({ page }) => {
  await open(page)
  await page.keyboard.press("Meta+n")
  await page.keyboard.type("audit")
  await expect(group(page, "Available to add").getByRole("listitem")).toHaveCount(1)
  await page.keyboard.press("ArrowDown")
  await expect(main(page).getByRole("button", { name: /^Pagination for the audit log/ })).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(field(page)).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(main(page).getByRole("button", { name: /^Handle retries/ })).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  await page.keyboard.press("Enter")
  await expect(main(page)).toHaveCount(0)
  await expect(page.locator(".titlebar .title")).toContainText("api #229")
})

test("takes a link, for later or to open, and knows one that is there", async ({ page }) => {
  await open(page)
  await field(page).fill("https://github.com/acme/worker/pull/412")
  await expect(main(page).getByText("It is in your list already.")).toBeVisible()
  await field(page).fill("https://github.com/acme/x/pull/5")
  await shot(page, "home-link")
  await main(page).getByRole("button", { name: "Add x #5 to your list" }).press("Enter")
  // That button is gone, and the keyboard goes on from the field.
  await expect(field(page)).toBeFocused()
  await expect(group(page, "Opened by you")).toContainText("acme/x #5")
  await expect(field(page)).toHaveValue("")
  await field(page).fill("https://github.com/acme/x/pull/6")
  await field(page).press("Enter")
  await expect(page.locator(".titlebar .title")).toContainText("x #6")
})

test("says when GitHub cannot be searched, and still filters what is here", async ({ page }) => {
  await open(page, "offline")
  await expect(main(page).getByText(/^Pull requests could not be searched online/)).toBeVisible()
  await expect(main(page).getByRole("button", { name: "Try again" })).toBeVisible()
  await field(page).fill("session")
  await expect(group(page, "Opened by you").getByRole("listitem")).toHaveCount(1)
  await shot(page, "home-offline")
})

test("with nothing in the list, the logo leads to the search, and back to the setup", async ({ page }) => {
  await open(page, "empty")
  await expect(group(page, "Assigned to you")).toContainText("The smoker's empty")
  await expect(group(page, "Available to add").getByRole("listitem")).toHaveCount(4)
  await shot(page, "home-empty")
  await page.getByRole("button", { name: "Your pull requests", exact: true }).click()
  await expect(main(page)).toHaveCount(0)
})

test("a narrow window and long titles", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 })
  await open(page)
  expect(await main(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await shot(page, "home-narrow")
})

test("one on GitLab is found by name or link, and opens like any other", async ({ page }) => {
  await open(page)
  await field(page).fill("https://gitlab.com/acme/tools/billing/-/merge_requests/18")
  await main(page).getByRole("button", { name: "Add billing #18 to your list" }).click()
  await expect(group(page, "Opened by you")).toContainText("acme/tools/billing #18")
  await field(page).fill("invoices")
  await main(page)
    .getByRole("button", { name: /^Round invoices once/ })
    .click()
  await expect(page.locator(".titlebar .title")).toContainText("billing #17")
  await page.keyboard.press("Meta+k")
  await page.getByRole("combobox", { name: /Search files, code/ }).fill("open this file")
  await expect(page.getByRole("option", { name: /Open this file on GitLab/ })).toBeVisible()
})
