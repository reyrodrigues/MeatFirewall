import { expect, test } from "@playwright/test"

test("the app loads without errors", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto("/?mock=default&latency=0")
  await expect(page.locator("#root")).toContainText("MeatFirewall")
  expect(errors).toEqual([])
})

test("the bridge reads the mock and streams an answer", async ({ page }) => {
  await page.goto("/e2e/harness.html?mock=default&latency=0")
  await expect(page.getByRole("heading")).toHaveText("Session-aware PR review")
  await page.getByRole("button", { name: "Ask" }).click()
  await expect(page.getByTestId("answer")).toHaveAttribute("data-done", "true")
  await expect(page.getByTestId("answer")).toContainText("src/detect.ts")
})

test("scenarios come from the URL", async ({ page }) => {
  await page.goto("/e2e/harness.html?mock=empty&latency=0")
  await expect(page.getByRole("heading")).toHaveText("No pull requests")
  await page.goto("/e2e/harness.html?mock=third-party&latency=0")
  await expect(page.getByRole("heading")).toHaveText("Handle retries")
})

test("window.__mfMock drives the client the screen uses", async ({ page }) => {
  await page.goto("/e2e/harness.html?mock=default&latency=0")
  await expect(page.getByRole("heading")).toHaveText("Session-aware PR review")
  await page.evaluate(() =>
    (window as unknown as { __mfMock: { pushCommit(id: string): void } }).__mfMock.pushCommit("acme-meatfirewall-1"),
  )
  await expect(page.getByTestId("updated")).toHaveText("acme-meatfirewall-1")
})
