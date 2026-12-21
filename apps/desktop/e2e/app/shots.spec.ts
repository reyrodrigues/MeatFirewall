import { test } from "@playwright/test"

/** Screenshots beside the designs. Run with SHOTS=<folder>. */
const dir = process.env.SHOTS
test.skip(!dir, "set SHOTS to take screenshots")

test("design 01: main review", async ({ page }) => {
  await page.goto("/?mock=default&latency=0")
  await page.getByRole("option", { name: /src\/reviewer\.ts/ }).waitFor()
  await page.getByRole("button", { name: "Play autopilot" }).click()
  await page.getByRole("button", { name: "Next step" }).click()
  await page.getByRole("button", { name: "Pause autopilot" }).click()
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${dir}/01-main.png` })
})

test("design 02: large file", async ({ page }) => {
  await page.goto("/?mock=large&latency=0")
  await page.getByTestId("chunked-diff-view").waitFor()
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${dir}/02-large.png` })
})

test("design 05: self-review publish", async ({ page }) => {
  await page.goto("/?mock=self&latency=0")
  await page.getByRole("button", { name: "Publish context…" }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Preview" }).waitFor()
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${dir}/05-publish.png` })
})

test("design 04: first run, then settings", async ({ page }) => {
  await page.goto("/?mock=no-model&latency=0")
  await page.getByRole("button", { name: "Continue without briefs" }).waitFor()
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${dir}/04-first-run.png` })
  await page.getByRole("button", { name: "Continue without briefs" }).click()
  await page.keyboard.press("Meta+,")
  await page.getByRole("navigation", { name: "Settings sections" }).waitFor()
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${dir}/04-models-route.png` })
})

test("empty", async ({ page }) => {
  await page.goto("/?mock=empty&latency=0")
  await page.getByText("Review your first pull request").waitFor()
  await page.screenshot({ path: `${dir}/empty.png` })
})

test("design 03: settings", async ({ page }) => {
  await page.goto("/?mock=default&latency=0")
  await page.getByRole("option", { name: /src\/reviewer\.ts/ }).waitFor()
  await page.keyboard.press("Meta+,")
  const nav = page.getByRole("navigation", { name: "Settings sections" })
  await nav.waitFor()
  for (const name of ["Models", "Agents"]) {
    await nav.getByText(name, { exact: false }).first().click()
    await page.waitForTimeout(500)
    await page.screenshot({ path: `${dir}/03-settings-${name.toLowerCase()}.png` })
  }
})

test("design 06: someone else's pull request", async ({ page }) => {
  await page.goto("/?mock=third-party&latency=0")
  await page.getByTestId("verdict-bar").waitFor()
  await page.waitForTimeout(600)
  await page.screenshot({ path: `${dir}/06-external.png` })
})
