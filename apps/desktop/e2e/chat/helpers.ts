import { expect, type Locator, type Page } from "@playwright/test"
import type { Harness } from "./harness/main.tsx"

declare global {
  interface Window {
    h: Harness
  }
}

export const PR = "rey-example-1"
export const A = "src/reviewer.ts"
export const B = "src/github.ts"

export async function open(page: Page, query = "") {
  await page.goto(`/${query}`)
  await page.waitForFunction(() => Boolean(window.h))
  const field = page.getByRole("textbox")
  await expect(field).toBeVisible()
  // The thread has loaded and effects have run.
  if (!query.includes("field")) await expect(page.getByText("Loading…")).toHaveCount(0)
  await field.click()
  return field
}

export const state = (field: Locator) =>
  field.evaluate((el: HTMLTextAreaElement) => ({ value: el.value, start: el.selectionStart, end: el.selectionEnd }))

/** Exact text and exact caret. Caret defaults to the end. */
export async function expectText(field: Locator, value: string, start = value.length, end = start) {
  await expect.poll(() => state(field)).toEqual({ value, start, end })
}

export const show = (page: Page, next: { prId?: string; path?: string; chunkIndex?: number }) =>
  page.evaluate((v) => window.h.show(v), next)

export const sends = (page: Page) =>
  page.evaluate(() => window.h.core.calls.filter((c) => c.method === "chat.send").map((c) => (c.input as { text: string }).text))
