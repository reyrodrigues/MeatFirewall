/** What jsdom cannot see: whether the text of a button can be read, and whether rows overlap. */
import { expect, test, type Locator } from "@playwright/test"

const contrast = (button: Locator) =>
  button.evaluate((el) => {
    const light = (css: string) => {
      const [r, g, b] = css
        .match(/[\d.]+/g)!
        .slice(0, 3)
        .map((v) => {
          const c = Number(v) / 255
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        }) as [number, number, number]
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const s = getComputedStyle(el)
    const [a, b] = [light(s.color), light(s.backgroundColor)].sort((x, y) => y - x) as [number, number]
    return (a + 0.05) / (b + 0.05)
  })

test("the main buttons in the brief can be read", async ({ page }) => {
  await page.goto("/?mock=no-model&latency=0")
  const choose = page.locator(".app-brief").getByRole("button", { name: "Choose a model" })
  await expect(choose).toHaveCount(1)
  expect(await contrast(choose)).toBeGreaterThan(4.5)

  await page.goto("/?mock=default&latency=0")
  await page.getByRole("button", { name: "Re-brief every file" }).click()
  const confirm = page.getByRole("button", { name: "Re-brief all files" })
  await expect(confirm).toBeInViewport()
  expect(await contrast(confirm)).toBeGreaterThan(4.5)
})

test("the rows of the file list do not overlap in the smallest window", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 })
  await page.goto("/?mock=default&latency=0")
  const rows = page.locator(".mf-file-row")
  await expect(rows.first()).toBeVisible()
  const cut = await rows.evaluateAll((els) => els.filter((el) => el.scrollHeight > el.clientHeight + 1).length)
  expect(cut).toBe(0)
})

test("the panels in the settings use the window up to a readable width, and are centered", async ({ page }) => {
  for (const [width, height] of [
    [1680, 1000],
    [960, 600],
  ] as const) {
    await page.setViewportSize({ width, height })
    for (const section of ["models", "review", "agents", "account", "privacy", "general"]) {
      await page.goto(`/?mock=default&latency=0#/settings/${section}`)
      const panels = page.locator(".settings-main .block")
      await expect(panels.first()).toBeVisible()
      const off = await panels.evaluateAll((els) =>
        els.map((el) => {
          const main = el.closest(".settings-main")!
          const s = getComputedStyle(main)
          const left = main.getBoundingClientRect().left + parseFloat(s.paddingLeft)
          const room = main.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)
          const box = el.getBoundingClientRect()
          return [Math.min(room, 820) - box.width, left + (room - box.width) / 2 - box.left].map((n) => Math.round(Math.abs(n)))
        }),
      )
      expect(
        off.flat().every((n) => n <= 1),
        `${section} at ${width}: ${JSON.stringify(off)}`,
      ).toBe(true)
      expect(await page.locator(".settings-main").evaluate((m) => m.scrollWidth - m.clientWidth)).toBe(0)
    }
  }
})
