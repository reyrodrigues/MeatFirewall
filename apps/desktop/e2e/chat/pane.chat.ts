import { expect, test } from "@playwright/test"
import { A, B, PR, expectText, open, sends, show } from "./helpers.ts"

const answer = (page: import("@playwright/test").Page, path = A) =>
  page.evaluate(([pr, p]) => window.h.core.answer(pr!, p!), [PR, path])
const delta = (page: import("@playwright/test").Page, id: string, text: string) =>
  page.evaluate(([i, t]) => window.h.core.delta(i!, t!), [id, text])
const gap = (page: import("@playwright/test").Page) =>
  page.getByRole("log").evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)

test("empty state asks a suggested question", async ({ page }) => {
  await open(page)
  await page.getByRole("button", { name: "What could break because of this?" }).click()
  expect(await sends(page)).toEqual(["What could break because of this?"])
  await expect(page.getByRole("article", { name: "You" })).toContainText("What could break")
  await expect(page.getByRole("textbox")).toBeFocused()
})

test("follows the stream only while the reader is at the bottom", async ({ page }) => {
  await open(page)
  const id = await answer(page)
  await delta(page, id, "paragraph\n\n".repeat(80))
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
  await page.getByRole("log").hover()
  await page.mouse.wheel(0, -600)
  await expect(page.getByRole("button", { name: "Latest ↓" })).toBeVisible()
  const top = await page.getByRole("log").evaluate((el) => el.scrollTop)
  await page.evaluate((i) => window.h.core.stream(i, "more text\n\n", 100, 3), id)
  await expect(page.locator('[data-status="done"]')).toHaveCount(1)
  expect(await page.getByRole("log").evaluate((el) => el.scrollTop)).toBe(top)
  await page.getByRole("button", { name: "Latest ↓" }).click()
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(1)
})

test("switching file during a stream keeps each thread to itself", async ({ page }) => {
  await open(page)
  const a = await answer(page, A)
  await delta(page, a, "alpha one. ")
  await show(page, { path: B })
  await delta(page, a, "alpha two. ")
  const b = await answer(page, B)
  await delta(page, b, "bravo. ")
  await expect(page.getByRole("log")).toContainText("bravo.")
  await expect(page.getByRole("log")).not.toContainText("alpha")
  await show(page, { path: A })
  await delta(page, a, "alpha three.")
  await expect(page.locator(".mfc-bot .mfc-md")).toHaveText("alpha one. alpha two. alpha three.")
})

test("stop by button and by Escape; queued questions say so; retry resends", async ({ page }) => {
  const field = await open(page)
  await page.keyboard.type("one")
  await page.keyboard.press("Enter")
  const id = await answer(page)
  await delta(page, id, "partial")
  await page.keyboard.type("two")
  await page.keyboard.press("Enter")
  await expect(page.locator('[data-status="queued"]')).toContainText("Queued")
  await expect(page.getByText("Thinking…")).toHaveCount(0)
  await page.keyboard.type("draft")
  await page.keyboard.press("Escape")
  await expect(page.locator(`[data-id="${id}"]`)).toContainText("Stopped")
  await expect(page.locator(`[data-id="${id}"]`)).toContainText("partial")
  await expectText(field, "draft")
  await page.locator(`[data-id="${id}"]`).getByRole("button", { name: "Retry" }).click()
  expect((await sends(page)).at(-1)).toBe("one")
  await expectText(field, "draft")

  // The queued question has had its turn.
  await page.evaluate(() => window.h.core.finish(window.h.core.history.find((m) => m.status === "queued")!.id))
  const again = await answer(page)
  await page.getByRole("button", { name: "Stop the reviewer" }).click()
  await expect(page.locator(`[data-id="${again}"]`)).toContainText("Stopped")
  await expect(page.getByRole("button", { name: "Stop the reviewer" })).toHaveCount(0)
  await expect(field).toBeFocused()
})

test("an error shows its reason and can be retried", async ({ page }) => {
  await open(page)
  await page.keyboard.type("why?")
  await page.keyboard.press("Enter")
  const id = await answer(page)
  await page.evaluate((i) => window.h.core.finish(i, "error", { error: "Rate limited" }), id)
  await expect(page.locator(`[data-id="${id}"]`)).toContainText("Rate limited")
  await expect(page.getByRole("status")).toHaveText("Answer failed: Rate limited")
  await page.getByRole("button", { name: "Retry" }).click()
  expect(await sends(page)).toEqual(["why?", "why?"])
})

test("hostile markdown loads nothing and runs nothing", async ({ page }) => {
  const requests: string[] = []
  page.on("request", (r) => { if (r.url().includes("evil")) requests.push(r.url()) })
  await open(page)
  const id = await answer(page)
  await delta(page, id, [
    '<img src="https://evil.example/a.png" onerror="window.pwned=1">',
    "![pixel](https://evil.example/b.png)",
    "![ref][r]",
    "[js](javascript:window.pwned=1) [http](http://evil.example) [rel](/evil) [ok](https://good.example/x)",
    "See `src/github.ts:12` and ../../etc/passwd.ts:1 or src/a.ts:3-9.",
    "",
    "[r]: https://evil.example/c.png",
  ].join("\n\n"))
  const bot = page.locator(".mfc-bot .mfc-md")
  await expect(bot).toContainText("See")
  await expect(bot.locator("img, a, script, iframe")).toHaveCount(0)
  await expect(bot.getByRole("link")).toHaveCount(1)
  await bot.getByRole("link", { name: "ok" }).click()
  await bot.getByRole("button", { name: "src/github.ts:12" }).click()
  await bot.getByRole("button", { name: "src/a.ts:3-9" }).click()
  expect(await page.evaluate(() => window.h.log)).toEqual(["link https://good.example/x", "file src/github.ts:12", "file src/a.ts:3"])
  expect(await page.evaluate(() => (window as { pwned?: number }).pwned)).toBeUndefined()
  expect(requests).toEqual([])
})

test("labels, focus order, visible focus and a quiet live region", async ({ page }) => {
  const field = await open(page, "?seed")
  await expect(field).toHaveAccessibleName(`Ask about ${A}`)
  await page.keyboard.type("x")
  await page.keyboard.press("Shift+Tab")
  await expect(page.getByRole("log")).toBeFocused()
  await page.keyboard.press("Alt+Tab")
  await expect(field).toBeFocused()
  await page.keyboard.press("Alt+Tab")
  const model = page.getByRole("button", { name: /Reviewer model/ })
  await expect(model).toBeFocused()
  expect(await model.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid")
  await page.keyboard.press("Alt+Tab")
  await expect(page.getByRole("button", { name: "Send" })).toBeFocused()

  const status = page.getByRole("status")
  const id = await answer(page)
  await delta(page, id, "token ")
  await expect(status).toHaveText("The reviewer is answering")
  await delta(page, id, "token token")
  await expect(status).toHaveText("The reviewer is answering")
  await page.evaluate((i) => window.h.core.finish(i), id)
  await expect(status).toHaveText("Answer ready")
  await expect(page.getByRole("log")).toHaveAttribute("aria-live", "off")
})
