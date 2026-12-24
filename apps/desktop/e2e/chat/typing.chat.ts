/** The typing suite (plan §8), on the chat composer and on a bare TextField. */
import { expect, test, type Locator, type Page } from "@playwright/test"
import { A, B, PR, expectText, open, sends, show, state } from "./helpers.ts"

// WebKit groups typing and pasting into undo steps its own way (a bare textarea does the same),
// so these walk the whole history instead of asserting each step.
async function undoAll(page: Page, field: Locator) {
  for (let i = 0; i < 8; i++) await page.keyboard.press("Meta+z")
  await expect(field).toHaveValue("")
}
async function redoAll(page: Page, field: Locator, value: string) {
  for (let i = 0; i < 8; i++) await page.keyboard.press("Meta+Shift+z")
  await expect(field).toHaveValue(value)
}

const SENTENCE = "The quick brown fox jumps over the lazy dog, 123 times; then it rests."

for (const [name, query] of [
  ["composer", ""],
  ["TextField", "?field"],
] as const) {
  test.describe(name, () => {
    test("type, including in the middle", async ({ page }) => {
      const field = await open(page, query)
      await page.keyboard.type(SENTENCE)
      await expectText(field, SENTENCE)
      for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft")
      await page.keyboard.type("XY")
      const at = SENTENCE.length - 6
      await expectText(field, SENTENCE.slice(0, at) + "XY" + SENTENCE.slice(at), at + 2)
      await page.keyboard.press("Backspace")
      await expectText(field, SENTENCE.slice(0, at) + "X" + SENTENCE.slice(at), at + 1)
    })

    test("select all, copy, paste and undo", async ({ page }) => {
      const field = await open(page, query)
      await page.keyboard.type("alpha beta")
      await page.keyboard.press("Meta+a")
      await expectText(field, "alpha beta", 0, 10)
      await page.keyboard.press("Meta+c")
      await page.keyboard.press("ArrowRight")
      await page.keyboard.type(" / ")
      await page.keyboard.press("Meta+v")
      await expectText(field, "alpha beta / alpha beta")
      await undoAll(page, field)
      await redoAll(page, field, "alpha beta / alpha beta")
      await page.keyboard.press("Meta+a")
      await page.keyboard.type("new")
      await expectText(field, "new")
      await page.keyboard.press("Meta+z")
      await expect(field).not.toHaveValue("new")
    })

    test("switching file and PR while typing loses nothing", async ({ page }) => {
      const field = await open(page, query)
      const text = "abcdefghijklmnopqrstuvwxyz0123456789"
      await page.evaluate((b) => setTimeout(() => window.h.show({ path: b }), 250), B)
      await page.keyboard.type(text, { delay: 15 })
      await expect(field).toBeFocused()
      const inB = (await state(field)).value
      expect(inB.length).toBeGreaterThan(0)
      expect(inB.length).toBeLessThan(text.length)
      await show(page, { path: A })
      const inA = (await state(field)).value
      expect(inA + inB).toBe(text)
      await expectText(field, inA)
      await show(page, { prId: "other-pr" })
      await expectText(field, "")
      await page.keyboard.type("other")
      await show(page, { prId: PR })
      await expectText(field, inA)
    })

    test("the caret and selection come back with the file", async ({ page }) => {
      const field = await open(page, query)
      await page.keyboard.type("hello world")
      for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft")
      await page.keyboard.press("Shift+ArrowRight")
      await show(page, { path: B })
      await show(page, { path: A })
      await expectText(field, "hello world", 6, 7)
      await page.keyboard.type("W")
      await expectText(field, "hello World", 7)
    })

    test("undo never brings another file's text across", async ({ page }) => {
      const field = await open(page, query)
      await page.keyboard.type("secret of A")
      await show(page, { path: B })
      for (let i = 0; i < 4; i++) await page.keyboard.press("Meta+z")
      await expectText(field, "")
      await page.keyboard.type("B")
      for (let i = 0; i < 4; i++) await page.keyboard.press("Meta+z")
      await expect(field).toHaveValue("")
      await show(page, { path: A })
      await expectText(field, "secret of A")
    })

    test("a re-render every 100 ms changes nothing", async ({ page }) => {
      const field = await open(page, query)
      const before = await page.evaluate(() => window.h.renders)
      await page.evaluate(() => window.h.startRerender(100))
      await page.keyboard.type(SENTENCE, { delay: 12 })
      await page.keyboard.press("Meta+a")
      await page.keyboard.press("Meta+c")
      await page.keyboard.press("ArrowRight")
      await page.keyboard.press("Meta+v")
      await page.waitForTimeout(350)
      await expectText(field, SENTENCE + SENTENCE)
      await undoAll(page, field)
      await redoAll(page, field, SENTENCE + SENTENCE)
      await page.keyboard.press("Meta+ArrowDown")
      for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowLeft")
      await page.waitForTimeout(350)
      await expectText(field, SENTENCE + SENTENCE, 2 * SENTENCE.length - 4)
      await expect(field).toBeFocused()
      expect(await page.evaluate(() => window.h.renders)).toBeGreaterThan(before + 10)
    })

    test("input-method composition and non-Latin text", async ({ page }) => {
      const field = await open(page, query)
      // What an input method commits arrives as inserted text.
      await page.keyboard.insertText("日本語 한글 é 👩‍👩‍👧")
      const committed = "日本語 한글 é 👩‍👩‍👧"
      await expectText(field, committed)
      // WebKit's order for the Enter that commits: compositionend, then keydown with keyCode 229.
      const prevented = await field.evaluate((el: HTMLTextAreaElement) => {
        const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...init })
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
        const during = key({ isComposing: true })
        el.dispatchEvent(during)
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "語" }))
        const legacy = key({ keyCode: 229 })
        el.dispatchEvent(legacy)
        const afterEnd = key({ keyCode: 13 })
        el.dispatchEvent(afterEnd)
        return {
          during: during.defaultPrevented,
          legacy: legacy.defaultPrevented,
          afterEnd: afterEnd.defaultPrevented,
          code: legacy.keyCode,
        }
      })
      expect(prevented).toEqual({ during: false, legacy: false, afterEnd: false, code: 229 })
      await expectText(field, committed)
      expect(await sends(page)).toEqual([])
    })

    test("very long text", async ({ page }) => {
      const field = await open(page, query)
      const long = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"lorem ipsum ".repeat(4)}`).join("\n")
      await page.keyboard.insertText(long)
      await expectText(field, long)
      await page.keyboard.type("END")
      await expectText(field, long + "END")
      await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(10_000, 10_000))
      await page.keyboard.type("MID")
      const next = long.slice(0, 10_000) + "MID" + long.slice(10_000) + "END"
      await expectText(field, next, 10_003)
      await show(page, { path: B })
      await show(page, { path: A })
      await expectText(field, next, 10_003)
    })

    test("window size changes (standing in for full screen) keep text and caret", async ({ page }) => {
      const field = await open(page, query)
      await page.keyboard.type(SENTENCE)
      await page.keyboard.press("ArrowLeft")
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.setViewportSize({ width: 320, height: 500 })
      await expectText(field, SENTENCE, SENTENCE.length - 1)
      await expect(field).toBeFocused()
    })
  })
}

test.describe("composer only", () => {
  test("typing while a response streams at high speed", async ({ page }) => {
    const field = await open(page)
    await page.evaluate(
      ([pr, path]) => {
        const id = window.h.core.answer(pr!, path!)
        window.h.core.stream(id, "streamed words and more\n\n", 800, 2)
      },
      [PR, A],
    )
    await page.keyboard.type(SENTENCE, { delay: 5 })
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft")
    await page.keyboard.type("!!", { delay: 30 })
    const at = SENTENCE.length - 5
    const expected = SENTENCE.slice(0, at) + "!!" + SENTENCE.slice(at)
    await expectText(field, expected, at + 2)
    await page.keyboard.press("Meta+z")
    await expect(field).not.toHaveValue(expected)
    await page.keyboard.press("Meta+Shift+z")
    await expect(field).toHaveValue(expected)
    await expect(field).toBeFocused()
  })

  test("it grows with its content, up to a limit", async ({ page }) => {
    const field = await open(page)
    const height = () => field.evaluate((el) => el.getBoundingClientRect().height)
    const one = await height()
    await page.keyboard.type("a")
    await page.keyboard.press("Shift+Enter")
    await page.keyboard.press("Shift+Enter")
    await page.keyboard.type("b")
    await expectText(field, "a\n\nb")
    expect(await height()).toBeGreaterThan(one + 10)
    for (let i = 0; i < 20; i++) await page.keyboard.press("Shift+Enter")
    expect(await height()).toBe(180)
    await page.keyboard.press("Meta+a")
    await page.keyboard.press("Backspace")
    expect(await height()).toBe(one)
  })

  test("Enter sends once and keeps focus", async ({ page }) => {
    const field = await open(page)
    await page.keyboard.type("first")
    await page.keyboard.press("Shift+Enter")
    await page.keyboard.type("second")
    await page.keyboard.press("Enter")
    await expectText(field, "")
    await expect(field).toBeFocused()
    expect(await sends(page)).toEqual(["first\nsecond"])
  })

  test("a draft survives a reload", async ({ page }) => {
    await open(page)
    await page.keyboard.type("keep me")
    await page.reload()
    await expect(page.getByRole("textbox")).toHaveValue("keep me")
  })

  test("a failed send gives the text back, in front of anything typed since", async ({ page }) => {
    const field = await open(page)
    await page.evaluate(() => {
      window.h.core.holdSends = true
      window.h.core.failures["chat.send"] = "no model"
    })
    await page.keyboard.type("question")
    await page.keyboard.press("Enter")
    await expectText(field, "")
    await page.keyboard.type("next")
    await page.keyboard.press("ArrowLeft")
    await page.evaluate(() => window.h.core.release())
    await expectText(field, "question\nnext", "question\nnex".length)
    await expect(page.getByRole("alert")).toHaveText("Not sent: no model")
  })

  test("a failed send returns to the file it was for", async ({ page }) => {
    const field = await open(page)
    await page.evaluate(() => {
      window.h.core.holdSends = true
      window.h.core.failures["chat.send"] = "offline"
    })
    await page.keyboard.type("for A")
    await page.keyboard.press("Enter")
    await show(page, { path: B })
    await page.keyboard.type("typing in B")
    await page.evaluate(() => window.h.core.release())
    await page.waitForTimeout(100)
    await expectText(field, "typing in B")
    await expect(page.getByRole("alert")).toHaveCount(0)
    await show(page, { path: A })
    await expectText(field, "for A")
  })
})

test.describe("quitting and restarting", () => {
  test("a question the core never received comes back after a relaunch, unsent", async ({ page }) => {
    const field = await open(page)
    await page.evaluate(() => {
      window.h.core.holdSends = true
    })
    await page.keyboard.type("a long question")
    await page.keyboard.press("Enter")
    await expectText(field, "")
    await page.keyboard.type("and more")
    await page.reload()
    await expect(page.getByRole("textbox")).toHaveValue("a long question\nand more")
    expect(await sends(page)).toEqual([])
    // Given back once: a second relaunch does not double it.
    await page.reload()
    await expect(page.getByRole("textbox")).toHaveValue("a long question\nand more")
  })

  test("a question that was sent does not come back", async ({ page }) => {
    const field = await open(page)
    await page.keyboard.type("sent")
    await page.keyboard.press("Enter")
    await expect(page.getByText("Sending…")).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole("textbox")).toHaveValue("")
    await expectText(field, "")
  })

  test("a core restart ends the streaming answer and leaves typing alone", async ({ page }) => {
    const field = await open(page)
    await page.evaluate(([pr, path]) => window.h.core.delta(window.h.core.answer(pr!, path!), "partial"), [PR, A])
    await page.keyboard.type("still typ")
    await page.evaluate(() => {
      window.h.core.setState("restarting")
      window.h.core.history.find((m) => m.status === "streaming")!.status = "stopped"
      window.h.core.setState("running")
    })
    await expect(page.locator('[data-status="stopped"]')).toContainText("partial")
    await expect(page.getByRole("button", { name: "Stop the reviewer" })).toHaveCount(0)
    await page.keyboard.type("ing")
    await expectText(field, "still typing")
    await expect(field).toBeFocused()
  })
})
