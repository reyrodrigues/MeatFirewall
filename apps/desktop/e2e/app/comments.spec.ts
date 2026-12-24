/** Comments on lines: from the code to the sidebar and into the review. */
import { expect, test, type Page } from "@playwright/test"

const PR = "acme-meatfirewall-1"
const cursor = (page: Page) => page.locator(".app-diff .at")
const field = (page: Page) => page.getByRole("textbox", { name: /^Comment on/ })
const cards = (page: Page) => page.locator(".mf-line-comments > article")
const pins = (page: Page) => page.locator(".app-diff .mf-pin:not(.mf-pin--add)")
const press = async (page: Page, ...keys: string[]) => {
  for (const key of keys) await page.keyboard.press(key)
}
const saved = (page: Page) => page.evaluate(async (prId) => (await (window as any).__mfMock.call("comments.list", { prId })).comments, PR)
const open = async (page: Page, query = "?mock=default&latency=0") => {
  await page.goto(`/${query}`)
  await expect(page.locator(".app-diff .dline").first()).toBeVisible()
}

test("a, type, Enter: a pin on the line, a card in the sidebar, and back in the code", async ({ page }) => {
  await open(page)
  await press(page, "]", "c")
  const row = await cursor(page).getAttribute("data-row-index")
  await press(page, "a")
  await expect(field(page)).toBeFocused()
  await expect(page.getByRole("tab", { name: /Comments/ })).toHaveAttribute("aria-selected", "true")
  await page.keyboard.type("Why jump here? a j")
  await press(page, "Enter")
  await expect(cards(page)).toHaveCount(1)
  await expect(cards(page)).toContainText("Why jump here? a j")
  await expect(page.locator(`.app-diff [data-row-index="${row}"] .mf-pin`)).toHaveText("1")
  // The keyboard is the diff's again, on the same line.
  await expect(field(page)).toHaveCount(0)
  expect(await cursor(page).getAttribute("data-row-index")).toBe(row)
  await press(page, "j")
  expect(await cursor(page).getAttribute("data-row-index")).not.toBe(row)
  await press(page, "k", "a")
  // The same line again rewords its comment.
  await expect(field(page)).toHaveValue("Why jump here? a j")
  await page.keyboard.type(" Or not.")
  await press(page, "Enter")
  await expect(cards(page)).toHaveText(/Or not\./)
  expect(await saved(page)).toHaveLength(1)
})

test("Escape keeps what was typed, another line saves it, and an empty one leaves nothing", async ({ page }) => {
  await open(page)
  await press(page, "]", "c", "a")
  await expect(field(page)).toBeFocused()
  await press(page, "Escape")
  await expect(field(page)).toHaveCount(0)
  expect(await saved(page)).toEqual([])

  await press(page, "a")
  await expect(field(page)).toBeFocused()
  await page.keyboard.type("first thought")
  await press(page, "Escape")
  await expect(field(page)).toHaveValue("first thought")
  await expect(field(page)).not.toBeFocused()
  await press(page, "j", "a")
  await expect(cards(page)).toHaveCount(1)
  await expect(field(page)).toBeFocused()
  await expect(field(page)).toHaveValue("")
  await page.keyboard.type("second thought")
  // Another file keeps it too.
  await page.getByRole("option", { name: /src\/detect\.ts/ }).click()
  await expect.poll(async () => (await saved(page)).map((c: { body: string }) => c.body)).toEqual(["first thought", "second thought"])
  await expect(pins(page)).toHaveCount(0)
})

test("with the mouse: +, the pin, the line in the sidebar, delete and undo", async ({ page }) => {
  await open(page)
  const line = page.locator(".app-diff .dline.add").first()
  await line.hover()
  await line.getByRole("button", { name: /^Comment on line/ }).click()
  await expect(field(page)).toBeFocused()
  await page.keyboard.type("Look")
  await page.locator(".mf-line-comment--draft").getByRole("button", { name: "Save" }).click()
  await expect(pins(page)).toHaveCount(1)

  await page.getByRole("tab", { name: /Brief/ }).click()
  await pins(page).click()
  await expect(cards(page)).toHaveClass(/is-active/)
  await press(page, "G")
  await cards(page).getByRole("button", { name: /^Line/ }).click()
  await expect(pins(page)).toBeInViewport()

  await cards(page).getByRole("button", { name: "Delete comment 1" }).click()
  await expect(pins(page)).toHaveCount(0)
  await page.getByRole("button", { name: "Undo" }).click()
  await expect(pins(page)).toHaveCount(1)
  await expect(cards(page)).toContainText("Look")
})

test("] a and [ a go from comment to comment, round the end", async ({ page }) => {
  await open(page)
  for (const text of ["one", "two"]) {
    await press(page, "]", "c", "a")
    await expect(field(page)).toBeFocused()
    await page.keyboard.type(text)
    await press(page, "Enter")
    await expect(field(page)).toHaveCount(0)
  }
  const active = page.locator(".mf-line-comments .is-active")
  await expect(active).toContainText("two")
  await press(page, "]", "a")
  await expect(active).toContainText("one")
  await press(page, "[", "a")
  await expect(active).toContainText("two")
})

test("in a large file the line is in its chunk", async ({ page }) => {
  await open(page, "?mock=large&latency=0")
  const current = page.locator(".chunk-card.current")
  await expect(current).toHaveAttribute("data-chunk-index", "3")
  await press(page, "]", "c", "a")
  await expect(field(page)).toBeFocused()
  await page.keyboard.type("in chunk four")
  await press(page, "Enter")
  await expect(current.locator(".mf-pin:not(.mf-pin--add)")).toHaveCount(1)
  await press(page, "]", "]")
  await expect(current).toHaveAttribute("data-chunk-index", "4")
  await press(page, "]", "a")
  await expect(current).toHaveAttribute("data-chunk-index", "3")
  await expect(current.locator(".mf-pin:not(.mf-pin--add)")).toBeInViewport()
})

test("a review shows the comments it will post, and they stay as posted", async ({ page }) => {
  await open(page)
  await page.getByRole("button", { name: "Select pull request" }).click()
  await page.getByRole("option", { name: /^Handle retries/ }).click()
  await expect(page.locator(".titlebar .title")).toContainText("worker #412")
  await expect(page.locator(".app-diff .dline.add").first()).toBeVisible()
  // What the author wrote is there to read, not to change.
  const theirs = cards(page).filter({ hasText: "Only a placeholder so far." })
  await expect(pins(page)).toHaveCount(1)
  await pins(page).click()
  await expect(theirs).toContainText("@dana")
  await expect(theirs.getByRole("button", { name: /Edit|Delete/ })).toHaveCount(0)
  await press(page, "g", "g", "a")
  await expect(field(page)).toBeFocused()
  await page.keyboard.type("Is this safe?")
  await press(page, "Enter")
  const mine = cards(page).filter({ hasText: "Is this safe?" })
  await expect(mine).toHaveCount(1)
  await expect(page.locator(".mf-line-comments")).toContainText("Only you see these until you submit your review.")

  // One flag decides the review; the rest is approved through the mock.
  await page.evaluate(async () => {
    const mock = (window as any).__mfMock
    const prId = (await mock.call("prs.list", {})).prs.find((p: any) => p.number === 412).id
    const view = await mock.call("prs.get", { prId })
    for (const f of view.files) await mock.call("verdicts.set", { prId, path: f.path, verdict: "approved", diffHash: f.diffHash })
  })
  await page
    .getByRole("button", { name: /^Submit/ })
    .first()
    .click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("region", { name: "Comments on lines" })).toContainText("Is this safe?")
  if (process.env.SHOTS) {
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${process.env.SHOTS}/comments-submit.png` })
  }
  await dialog
    .getByRole("button", { name: /^Publish approval/ })
    .last()
    .click()
  await expect(dialog).toHaveCount(0)
  // Approved, it leaves the list.
  const toast = page.locator(".app-toast")
  await expect(toast).toContainText("Approved worker #412")
  await expect(page.locator(".titlebar .title")).not.toContainText("worker #412")
  await toast.getByRole("button", { name: "Keep in list" }).click()
  await expect(page.locator(".titlebar .title")).toContainText("worker #412")
  await page.getByRole("tab", { name: /Comments/ }).click()
  await expect(mine).toContainText("Posted")
  await expect(mine.getByRole("button", { name: /Edit|Delete/ })).toHaveCount(0)
})

test("on your own pull request they go out with the context", async ({ page }) => {
  await open(page, "?mock=self&latency=0")
  await press(page, "]", "c", "a")
  await expect(field(page)).toBeFocused()
  await page.keyboard.type("Start reading here")
  if (process.env.SHOTS) {
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${process.env.SHOTS}/comments-writing.png` })
  }
  await press(page, "Enter")
  await expect(page.locator(".mf-line-comments")).toContainText("Yours are posted on their lines when you upload your context.")
  await press(page, "j", "j", "j", "a")
  await expect(field(page)).toBeFocused()
  await page.keyboard.type("A second one, a little longer, so that it takes more than a single line of the sidebar to say.")
  await press(page, "Enter")
  await expect(cards(page)).toHaveCount(2)
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/comments-pins.png` })
  await page.getByRole("button", { name: "Upload context" }).click()
  const dialog = page.getByRole("dialog")
  await dialog.getByRole("button", { name: "Preview" }).click()
  await expect(dialog).toContainText("Start reading here")
  await expect(dialog.getByRole("region", { name: "Comments on lines" })).toContainText("A second one")
  await expect(dialog).toContainText("and 2 comments on their lines")
  await dialog.getByRole("button", { name: "Upload context" }).click()
  await expect(dialog).toHaveCount(0)
  // Uploaded, it leaves the list.
  await page.locator(".app-toast").filter({ hasText: "Uploaded" }).getByRole("button", { name: "Keep in list" }).click()
  // Back as conversations on GitHub, each of them once.
  await page.getByRole("tab", { name: /Comments/ }).click()
  await expect(cards(page).filter({ hasText: "Start reading here" })).toHaveCount(1)
  await expect(
    cards(page)
      .first()
      .getByRole("button", { name: /Edit|Delete/ }),
  ).toHaveCount(0)
})

test("what is on GitHub already is at its line, with its replies, and what is settled is folded away", async ({ page }) => {
  await open(page, "?mock=default&latency=0")
  await page.getByText("prereview.ts").first().click()
  await page.getByRole("tab", { name: /Comments/ }).click()
  const asked = cards(page).filter({ hasText: "across renames" })
  await expect(asked).toContainText("Line 344")
  await expect(asked).toContainText("@dana")
  await expect(asked.locator("strong")).toHaveText("stable")
  await expect(asked).toContainText("Yes, the old path is part of it.")
  await expect(asked.getByRole("button", { name: /Edit|Delete/ })).toHaveCount(0)
  await expect(page.getByRole("button", { name: /Comment \d+ by @dana on line 344/ })).toBeVisible()
  await expect(cards(page).filter({ hasText: "twice" })).toContainText("This code has changed since.")
  await expect(page.getByText("Typo in the name.")).toBeHidden()
  await page.getByText("Resolved (1)").click()
  await expect(page.getByText("Typo in the name.")).toBeVisible()
  await page.getByText("On the whole pull request (3, 1 hidden)").click()
  await expect(page.getByText("two questions on the cache")).toBeVisible()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/comments-imported.png` })
})

test("a long report is folded, its table is a table, and what is irrelevant is one line that opens", async ({ page }) => {
  await open(page, "?mock=default&latency=0")
  await page.getByText("prereview.ts").first().click()
  await page.getByRole("tab", { name: /Comments/ }).click()
  // On a line: hidden, but there, and its pin opens it.
  const quiet = cards(page).filter({ hasText: "Hidden: Coverage without a problem" })
  await expect(quiet.getByRole("button", { expanded: false })).toBeVisible()
  await page.getByRole("button", { name: /by @coverage\[bot\] on line 346/ }).click()
  await expect(quiet.getByRole("button", { expanded: true })).toBeVisible()

  await page.getByText("On the whole pull request (3, 1 hidden)").click()
  const report = page.locator(".mf-line-comments__list > article").filter({ hasText: "Changes recommended" })
  await expect(report.getByRole("cell", { name: "Stricter history types." }).first()).toBeAttached()
  expect((await report.boundingBox())!.height).toBeLessThan(330)
  await report.getByRole("button", { name: "Show all of this comment" }).click()
  expect((await report.boundingBox())!.height).toBeGreaterThan(800)
  expect(await report.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await report.getByRole("button", { name: "Show less of this comment" }).click()
  await expect(report).toBeInViewport()

  const preview = page.locator(".mf-line-comments__list > article").last()
  await expect(preview).toContainText("Preview")
  await expect(preview).toContainText("Hidden: Link to a preview")
  await expect(preview.getByRole("link")).toHaveCount(0)
  await preview.getByRole("button").click()
  await expect(preview.getByRole("link", { name: "https://preview-1.example.com/" })).toBeVisible()
})

test("the pull request's description opens from its title and from the search", async ({ page }) => {
  await open(page)
  await page.locator(".titlebar .title").click()
  const dialog = page.getByRole("dialog", { name: "Session-aware PR review" })
  await expect(dialog.getByRole("heading", { name: "How to test" })).toBeVisible()
  await expect(dialog.getByRole("cell", { name: "Resuming checks the model" })).toBeVisible()
  await press(page, "Escape")
  await expect(dialog).toHaveCount(0)
  await page.getByRole("button", { name: "Search", exact: true }).click()
  await page.keyboard.type("description")
  await page.getByRole("option", { name: /Read the pull request's description/ }).click()
  await expect(dialog).toBeVisible()
})
