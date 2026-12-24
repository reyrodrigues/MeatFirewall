/** Focus and typed text across the panes and shared overlays, in real WebKit. */
import { expect, test, type Page } from "@playwright/test"

test.use({ viewport: { width: 1200, height: 700 } })

const composer = (page: Page) => page.getByRole("textbox", { name: /^Ask about/ })
const filter = (page: Page) => page.getByRole("searchbox", { name: "Filter files" })

async function review(page: Page, query = "?mock=default&latency=5") {
  await page.goto(`/panes.html${query}`)
  await expect(composer(page)).toBeVisible()
  await composer(page).click()
}

test("the macOS Ctrl text keys stay in the field; Command shortcuts still work", async ({ page }) => {
  await review(page)
  await page.keyboard.type("hello")
  await page.keyboard.press("Control+a")
  await page.keyboard.press("Control+f")
  await page.keyboard.type("X")
  await page.keyboard.press("Control+n")
  await page.keyboard.type("Y")
  await expect(composer(page)).toBeFocused()
  // Start of line, one right, then down (the end, on one line): WebKit's own editing keys.
  await expect(composer(page)).toHaveValue("hXelloY")
  await expect(page.getByLabel("Pull request URL")).toHaveCount(0)
  await page.keyboard.press("Meta+f")
  await expect(filter(page)).toBeFocused()
  await page.keyboard.press("Meta+n")
  await expect(page.getByLabel("Pull request URL")).toBeFocused()
})

test("the panes agree on the fallback file, and a core that failed can be restarted", async ({ page }) => {
  await review(page)
  const path = await page.locator(".is-current[data-file-path]").getAttribute("data-file-path")
  await expect(composer(page)).toHaveAccessibleName(`Ask about ${path}`)
  await expect(page.getByTestId("diff-file-header")).toContainText(path!)
  await page.keyboard.type("kept")
  await page.evaluate(() => (window as unknown as { __mfMock: { crash(): void; recover(): Promise<void> } }).__mfMock.crash())
  await page.evaluate(() => (window as unknown as { __mfMock: { recover(): Promise<void> } }).__mfMock.recover())
  await expect(composer(page)).toHaveValue("kept")
  await expect(composer(page)).toBeFocused()
})

test("row backgrounds reach the end of a long line when scrolled sideways", async ({ page }) => {
  await review(page)
  await page.locator('[data-file-path="src/reviewer.ts"]').click()
  const viewport = page.getByTestId("unified-diff-viewport")
  await expect(viewport.locator(".dline.add").first()).toBeVisible()
  // The sample lines are short: lengthen one as a long source line would.
  const widths = await viewport.evaluate((el) => {
    el.querySelector(".dline.add .code")!.textContent = "x".repeat(400)
    const rows = [...el.querySelectorAll(".dline, .hunk-head")].map((r) => Math.round(r.getBoundingClientRect().width))
    return { scroll: el.scrollWidth, client: el.clientWidth, min: Math.min(...rows) }
  })
  expect(widths.scroll).toBeGreaterThan(widths.client + 500)
  expect(widths.min).toBeGreaterThanOrEqual(widths.scroll - 1)
})

async function dialog(page: Page) {
  await page.goto("/panes.html?mock=default&latency=0&dialog")
  await page.getByRole("button", { name: "Open dialog" }).click()
  await expect(page.getByRole("dialog", { name: "Request changes" })).toBeVisible()
  return page.getByRole("textbox", { name: "Note" })
}

test("a dialog keeps its autoFocus field, so a space types a space", async ({ page }) => {
  const note = await dialog(page)
  await expect(note).toBeFocused()
  await page.keyboard.type("a b")
  await expect(note).toHaveValue("a b")
  await expect(page.getByRole("dialog", { name: "Request changes" })).toBeVisible()
})

test("composing Escape, a popover's Escape and a backdrop press keep the typed text", async ({ page }) => {
  const note = await dialog(page)
  await page.keyboard.type("long note")
  await note.evaluate((el) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, isComposing: true, bubbles: true, cancelable: true })),
  )
  await expect(note).toHaveValue("long note")

  await page.getByRole("button", { name: "More" }).click()
  await expect(page.getByRole("textbox", { name: "In popover" })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("textbox", { name: "In popover" })).toHaveCount(0)
  await expect(note).toHaveValue("long note")

  await note.click()
  await page.mouse.click(5, 5)
  await expect(note).toBeFocused()
  await page.keyboard.type("!")
  await expect(note).toHaveValue("long note!")
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
})

test("an error appearing under a bare Input does not interrupt typing", async ({ page }) => {
  await dialog(page)
  const link = page.getByRole("textbox", { name: "Link" })
  await link.click()
  await page.keyboard.type("abcdef")
  await expect(page.getByRole("alert")).toHaveText("Not a link")
  await expect(link).toHaveValue("abcdef")
  await expect(link).toBeFocused()
})
