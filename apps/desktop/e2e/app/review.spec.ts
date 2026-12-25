/** The assembled window in WebKit against the mock core. */
import { expect, test, type Page } from "@playwright/test"

const PR = "acme-meatfirewall-1"

const header = (page: Page) => page.getByTestId("diff-file-header")
const verdicts = (page: Page) => page.getByTestId("verdict-bar")
const approve = (page: Page) => verdicts(page).getByRole("button", { name: /^(Re-approve|Approved?|Looks good)$/ })
const chat = (page: Page) => page.getByRole("textbox", { name: /^Ask about/ })
const row = (page: Page, path: string) => page.getByRole("option", { name: new RegExp(path.replaceAll(".", "\\.")) })
const autopilot = (page: Page) => page.getByRole("region", { name: "Autopilot controls" })

async function open(page: Page, query = "") {
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.goto(`/?mock=default&latency=0${query}`)
  await expect(approve(page)).toBeEnabled()
  return errors
}

/** The stored verdicts, asked of the mock itself. */
const stored = (page: Page, prId = PR) =>
  page.evaluate(async (id) => {
    const mock = (window as any).__mfMock
    const view = await mock.call("prs.get", { prId: id })
    const out: { path: string; verdict: string | null; matches: boolean }[] = []
    for (const f of view.files) {
      const diff = await mock.call("files.diff", { prId: id, path: f.path })
      out.push({ path: f.path, verdict: f.verdict?.verdict ?? null, matches: f.verdict?.diffHash === diff.diffHash })
    }
    return out
  }, prId)

/** Approves until the bar stops moving on. */
/** Returns how often it had to confirm a large file with unread chunks. */
async function approveTheRest(page: Page) {
  const anyway = verdicts(page).getByRole("button", { name: /anyway$/ })
  let confirmed = 0
  for (let i = 0; i < 20; i++) {
    await expect(approve(page)).toBeEnabled()
    if ((await approve(page).textContent())?.includes("Approved")) break
    const before = await header(page).textContent()
    const next = await verdicts(page).locator(".mf-verdicts__next").count()
    const decided = async () =>
      next
        ? (await header(page).textContent()) !== before
        : await verdicts(page)
            .getByRole("button", { name: /^(Upload context|Submit review)$/ })
            .isEnabled()
    await approve(page).click()
    await expect.poll(async () => (await anyway.count()) > 0 || (await decided())).toBe(true)
    if (await anyway.count()) {
      confirmed++
      await anyway.click()
      await expect.poll(decided).toBe(true)
    }
    if (!next) break
  }
  return confirmed
}

test("open a PR, read the brief, ask, request changes, approve the rest, preview the submission", async ({ page }) => {
  const errors = await open(page)

  await page.getByRole("button", { name: "Select pull request" }).click()
  await page.getByRole("option", { name: /^Handle retries/ }).click()
  await expect(page.locator(".titlebar .title")).toContainText("worker #412")
  await expect(approve(page)).toBeEnabled()
  await page.getByRole("button", { name: "Select pull request" }).click()
  await page.getByRole("option", { name: /^Session-aware/ }).click()
  await expect(header(page)).toContainText("src/reviewer.ts")

  await expect(page.locator(".app-brief")).toContainText(/Severity|Moderate/)
  await expect(page.locator('.app-brief [aria-current="step"]')).toBeVisible()

  await chat(page).fill("Why did this change?")
  await chat(page).press("Enter")
  await expect(chat(page)).toHaveValue("")
  await expect(page.locator(".app-chat")).toContainText("Why did this change?")

  await verdicts(page)
    .getByRole("button", { name: /^(Request changes|Flag for colleagues)$/ })
    .click()
  const note = page.getByRole("textbox", { name: /(Change request note|Note for colleagues) for src\/reviewer\.ts/ })
  await note.fill("Keep the old fallback.")
  await note.press("Enter")
  await expect(header(page)).not.toContainText("src/reviewer.ts")

  expect(await approveTheRest(page)).toBe(1)
  const result = await stored(page)
  expect(result.find((f) => f.path === "src/reviewer.ts")).toMatchObject({ verdict: "changes", matches: true })
  // Every verdict carries the hash of its own file's diff.
  expect(result.filter((f) => f.verdict && !f.matches)).toEqual([])
  expect(result.filter((f) => f.verdict === "approved").length).toBeGreaterThan(4)

  await expect(verdicts(page)).toContainText("1 flagged")
  // It is the person's own PR: what they flagged goes to colleagues with the context.
  await page.getByRole("button", { name: "Upload context" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText("Keep the old fallback.")
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  expect(errors).toEqual([])
})

test("an approved self-review previews the context it would publish", async ({ page }) => {
  await page.goto("/?mock=self&latency=0")
  await page.getByRole("button", { name: "Upload context" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("checkbox", { name: /cloud/i })).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: "Sign in" })).toHaveCount(0)
  await dialog.getByRole("button", { name: "Preview" }).click()
  await expect(dialog).toContainText(/MeatFirewall|context/i)
})

test("typing goes on uninterrupted while events arrive, and the file never moves", async ({ page }) => {
  await open(page)
  await autopilot(page).getByRole("button", { name: "Play autopilot" }).click()
  await chat(page).click()
  await expect(autopilot(page)).toContainText("Paused")
  const before = await header(page).textContent()

  const text = "The retry loop looks unbounded when the server answers 429 with no header. Is that intended?"
  const typing = chat(page).pressSequentially(text, { delay: 15 })
  for (const path of ["src/reviewer.ts", "gui/state.ts", "src/context.ts", "src/reviewer.ts"]) {
    await page.evaluate(([id, p]) => (window as any).__mfMock.pushCommit(id, p), [PR, path])
    await page.waitForTimeout(250)
  }
  await typing
  await expect(chat(page)).toHaveValue(text)
  await expect(chat(page)).toBeFocused()
  expect((await header(page).textContent())?.startsWith("src/reviewer.ts")).toBe(true)
  expect(before?.startsWith("src/reviewer.ts")).toBe(true)

  // A crash and recovery in the middle of it loses nothing either.
  await page.evaluate(() => (window as any).__mfMock.crash())
  await expect(page.getByTestId("core-failed")).toBeVisible()
  await page.getByRole("button", { name: "Restart", exact: true }).click()
  await expect(page.getByTestId("core-failed")).toHaveCount(0)
  await expect(chat(page)).toHaveValue(text)
  await expect(approve(page)).toBeEnabled()
})

test("the chat takes instructions: skip, chunks, back, and a request with a question", async ({ page }) => {
  const errors = await open(page)
  const say = async (text: string) => {
    await page.keyboard.type(text)
    await page.keyboard.press("Enter")
  }
  const notice = page.locator(".mfc-notice")
  const calls = () => page.locator(".mfc-user").count()
  const at = (path: string) => expect(header(page)).toContainText(path)
  await chat(page).click()

  // Into the large file and through its chunks, without leaving the keyboard or calling the model.
  await say("open chunks.ts")
  await at("src/chunks.ts")
  await expect(notice).toContainText("Left src/reviewer.ts undecided.")
  await expect(chat(page)).toBeFocused()
  await say("chunk 2")
  await expect(chat(page)).toHaveAccessibleName(/chunk 2 of/)
  await expect(page.getByTestId("diff-pane")).toContainText(/chunk 2/i)
  await say("next chunk")
  await expect(chat(page)).toHaveAccessibleName(/chunk 3 of/)
  // A chunk clicked in the diff pane does not hold on against the next instruction.
  await say("previous chunk")
  await expect(chat(page)).toHaveAccessibleName(/chunk 2 of/)
  await say("chunk 99")
  await expect(notice).toContainText(/has \d+ chunks/)
  await say("skip")
  await expect(header(page)).not.toContainText("src/chunks.ts")
  await notice.getByRole("button", { name: "Go back" }).click()
  await at("src/chunks.ts")
  await expect(chat(page)).toHaveAccessibleName(/chunk 2 of/)
  expect(await calls()).toBe(0)

  // Said another way, the model does it. The question waits in the new file's field: the model may
  // have it from the pull request, so only the person sends it.
  await chat(page).click()
  await say("I have seen enough, take me to the next file and explain what changed")
  await expect(header(page)).not.toContainText("src/chunks.ts")
  await expect(chat(page)).toHaveValue("explain what changed")
  await expect(page.locator(".mfc-user", { hasText: "explain what changed" })).toHaveCount(0)
  await page.keyboard.press("Enter")
  await expect(page.locator(".mfc-user").last()).toContainText("explain what changed")
  // Nothing was decided along the way.
  expect((await stored(page)).filter((f) => f.verdict === "approve" && !f.matches)).toEqual([])
  expect(errors).toEqual([])
})

test("a move that arrives while the person is typing waits for them", async ({ page }) => {
  await page.goto("/?mock=default&latency=400")
  await expect(approve(page)).toBeEnabled()
  await chat(page).click()
  await page.keyboard.type("please take me to the next file now")
  await page.keyboard.press("Enter")
  await page.keyboard.type("wait")
  const before = "src/reviewer.ts"
  const go = page.locator(".mfc-notice").getByRole("button", { name: "Go now" })
  await expect(go).toBeVisible()
  await expect(header(page)).toContainText(before)
  await go.click()
  await expect(header(page)).not.toContainText(before)
})

test("a move from the model waits behind the model picker and other text fields", async ({ page }) => {
  await open(page)
  const emit = () =>
    page.evaluate(() =>
      (window as any).__mfMock.emit("review.move", {
        prId: "acme-meatfirewall-1",
        path: "src/reviewer.ts",
        move: { action: "next_file", thenAsk: "Send me" },
      }),
    )
  const go = page.locator(".mfc-notice").getByRole("button", { name: "Go now" })
  await page.getByPlaceholder("Filter files…").click()
  await emit()
  await expect(go).toBeVisible()
  await expect(header(page)).toContainText("src/reviewer.ts")
  await go.click()
  await expect(header(page)).not.toContainText("src/reviewer.ts")
  await expect(chat(page)).toHaveValue("Send me")
  await expect(page.locator(".mfc-user", { hasText: "Send me" })).toHaveCount(0)
})

test("voice: commands without pressing anything, and a dictated question", async ({ page }) => {
  const errors = await open(page, "&mic=granted")
  const say = (text: string) => page.evaluate((t) => (window as any).__mfVoice.say(t), text)
  const running = () => page.evaluate(() => (window as any).__mfVoice.running)
  const mic = page.getByRole("button", { name: "Dictate a question" })
  const hands = page.getByRole("button", { name: "Hands-free" })
  await expect(hands).toHaveAttribute("data-live", "true")

  await say("Open chunks")
  await expect(header(page)).toContainText("src/chunks.ts")
  await say("Chunk two.")
  await expect(chat(page)).toHaveAccessibleName(/chunk 2 of/)
  await say("next chunk")
  await expect(chat(page)).toHaveAccessibleName(/chunk 3 of/)
  // Talk that is not a command goes nowhere.
  await say("I think we should get lunch")
  await expect(page.getByText("not a command")).toBeVisible()
  await expect(chat(page)).toHaveValue("")

  // Commands and dictation share the microphone.
  await mic.click()
  await say("What could break")
  await say("if this is empty?")
  await expect(chat(page)).toHaveValue("What could break if this is empty?")
  await say("previous chunk")
  await expect(chat(page)).toHaveAccessibleName(/chunk 2 of/)
  await expect(chat(page)).toHaveValue("What could break if this is empty?")
  await say("Send.")
  await expect(page.locator(".mfc-user").last()).toContainText("What could break if this is empty?")
  await expect(chat(page)).toHaveValue("")
  await expect(mic).toHaveAttribute("aria-pressed", "false")

  // Closed while the review is covered, and when turned off.
  await page.keyboard.press("Meta+,")
  await expect.poll(running).toBe(false)
  await expect(page.locator(".settings-main .block").first()).toBeVisible()
  await page.keyboard.press("Escape")
  await expect.poll(running).toBe(true)
  await hands.click()
  await expect.poll(running).toBe(false)
  await expect(hands).toHaveAttribute("aria-pressed", "false")
  expect(errors).toEqual([])
})

test("voice: holding V talks, and letting go keeps the last words", async ({ page }) => {
  const errors = await open(page)
  const voice = (call: "say" | "begin", text: string) => page.evaluate(([c, t]) => (window as any).__mfVoice[c!](t), [call, text])
  const running = () => page.evaluate(() => (window as any).__mfVoice.running)
  const sent = page.locator(".mfc-user").last()
  const mic = page.getByRole("button", { name: /Dictate a question|Stop dictating/ })
  // Hands-free may be on by choice, but without permission nothing listens yet.
  await expect.poll(running).toBe(false)

  await page.keyboard.down("v")
  await expect.poll(running).toBe(true)
  await expect(page.getByText("let go of V")).toBeVisible()
  await expect(mic).toHaveAttribute("aria-pressed", "true")
  await voice("say", "What could break")
  await page.keyboard.down("v") // the key repeats
  await voice("begin", "if this is empty?")
  await page.keyboard.up("v")
  // Quicker than the last words, which still go along.
  await page.keyboard.press("Enter")
  await expect(sent).toContainText("What could break if this is empty?")
  await expect(chat(page)).toHaveValue("")
  await expect(mic).toHaveAttribute("aria-pressed", "false")

  // Commands work as well, and pressing again at once still listens.
  const before = await header(page).textContent()
  await page.keyboard.down("v")
  await expect.poll(running).toBe(true)
  await voice("begin", "Open chunks")
  await page.keyboard.up("v")
  await page.keyboard.down("v")
  await expect(header(page)).toContainText("src/chunks.ts")
  expect(before).not.toContain("src/chunks.ts")
  await expect.poll(running).toBe(true)
  await voice("begin", "Why?")
  await page.keyboard.up("v")
  await expect(chat(page)).toHaveValue("Why?")

  // In a text field it is a letter, and the hold does not leave the cursor in one.
  await expect(chat(page)).not.toBeFocused()
  await chat(page).fill("")
  await page.keyboard.press("v")
  await expect(chat(page)).toHaveValue("v")
  await chat(page).fill("")
  await page.keyboard.press("Escape")

  // A note takes several holds.
  const note = page.getByRole("textbox", { name: /Change request note|Note for colleagues/ })
  await page.keyboard.down("v")
  await expect.poll(running).toBe(true)
  await voice("begin", "Flag this")
  await page.keyboard.up("v")
  await expect(note).toBeVisible()
  await expect(note).not.toBeFocused()
  await page.keyboard.down("v")
  await expect.poll(running).toBe(true)
  await voice("begin", "This leaks")
  await page.keyboard.up("v")
  await expect(note).toHaveValue("This leaks")

  // Not behind a dialog.
  await page.keyboard.press("Meta+k")
  await page.keyboard.press("Tab")
  await page.keyboard.down("v")
  expect(await page.evaluate(() => (window as any).__mfVoice.unsaid)).toBe("")
  await page.keyboard.up("v")
  expect(errors).toEqual([])
})

/** Says it while V is held, and waits until the last words were heard and the microphone is open again. */
async function hold(page: Page, text: string) {
  await page.keyboard.down("v")
  await page.locator('.mfv-mic[data-live="true"]').waitFor({ state: "attached" })
  await page.evaluate((t) => (window as any).__mfVoice.begin(t), text)
  await page.keyboard.up("v")
  await expect.poll(() => page.evaluate(() => (window as any).__mfVoice.running)).toBe(true)
}

test("voice: a verdict needs V held, and a confirmation that is about this file", async ({ page }) => {
  const errors = await open(page, "&mic=granted")
  const say = (text: string) => page.evaluate((t) => (window as any).__mfVoice.say(t), text)
  const verdicts = () => page.evaluate(() => (window as any).__mfVerdicts)
  await page.evaluate(() => {
    const mock = (window as any).__mfMock,
      call = mock.call.bind(mock),
      seen: unknown[] = ((window as any).__mfVerdicts = [])
    mock.call = (method: string, input: any) => (
      method === "verdicts.set" && seen.push([input.path, input.verdict, input.note ?? null]),
      call(method, input)
    )
  })
  const prompt = page.locator(".app-spoken")
  await expect(page.getByRole("button", { name: "Hands-free" })).toHaveAttribute("data-live", "true")
  await expect(header(page)).toContainText("src/reviewer.ts")

  await say("Confirm.")
  await expect(page.getByText("Nothing to confirm.")).toBeVisible()
  // What the room says decides nothing.
  await say("Approve.")
  await expect(page.getByText("Hold V for verdicts and publishing.")).toBeVisible()
  await expect(prompt).toHaveCount(0)
  await hold(page, "Approve.")
  await expect(prompt).toContainText("Mark src/reviewer.ts as checked?")
  // Talk neither confirms nor cancels; a move takes the question back.
  await say("yes I can confirm that")
  await expect(prompt).toContainText("Mark src/reviewer.ts as checked?")
  await say("open detect")
  await expect(prompt).toHaveCount(0)
  await hold(page, "confirm")
  expect(await verdicts()).toEqual([])
  await say("open reviewer")
  await expect(header(page)).toContainText("src/reviewer.ts")
  await hold(page, "approve")
  await expect(prompt).toContainText("Mark src/reviewer.ts as checked?")
  await say("cancel")
  await expect(prompt).toHaveCount(0)
  await hold(page, "approve this file")
  await expect(prompt).toContainText("Mark src/reviewer.ts as checked?")
  await say("Confirm")
  await expect(page.getByText("Hold V and say “confirm” to go ahead.")).toBeVisible()
  await expect(prompt).toContainText("Mark src/reviewer.ts as checked?")
  expect(await verdicts()).toEqual([])
  await hold(page, "Confirm")
  await expect.poll(verdicts).toEqual([["src/reviewer.ts", "approved", null]])

  // A change request: opened, dictated and saved.
  await expect(header(page)).not.toContainText("src/reviewer.ts")
  await say("Request changes.")
  await expect(prompt).toHaveCount(0)
  await hold(page, "Request changes.")
  await expect(prompt).toContainText("Say what they should look at")
  await hold(page, "Please approve")
  // Dictating hands-free works too, and must not leave the cursor in the note, where V is a letter.
  await say("the budget")
  await say("first")
  await say("Save.")
  await expect(prompt).toContainText("Hold V and say “save”")
  await expect(page.getByRole("textbox", { name: /^(Change request note|Note for colleagues)/ })).toHaveValue(
    "Please approve the budget first",
  )
  expect(await verdicts()).toHaveLength(1)
  await hold(page, "Save.")
  await expect.poll(async () => (await verdicts()).length).toBe(2)
  expect((await verdicts())[1].slice(1)).toEqual(["changes", "Please approve the budget first"])
  await expect(prompt).toHaveCount(0)
  // Files are still undecided.
  await hold(page, "publish")
  await expect(page.getByText("left to check").last()).toBeVisible()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  expect(errors).toEqual([])
})

test("voice: publishing is opened, read, and confirmed", async ({ page }) => {
  await page.goto("/?mock=self&latency=0&mic=granted")
  const say = (text: string) => page.evaluate((t) => (window as any).__mfVoice.say(t), text)
  const running = () => page.evaluate(() => (window as any).__mfVoice.running)
  const prompt = page.locator(".app-spoken")
  const dialog = page.getByRole("dialog", { name: "Upload context for your colleagues" })
  await expect.poll(running).toBe(true)
  await say("Publish")
  await expect(page.getByText("Hold V for verdicts and publishing.")).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await hold(page, "Publish")
  await expect(dialog.getByRole("button", { name: "Upload context", exact: true })).toBeEnabled()
  await expect(prompt).toContainText("Say “scroll down”")
  await say("scroll down")
  await expect.poll(() => dialog.locator(".mf-card__body").evaluate((b) => b.scrollTop)).toBeGreaterThan(0)
  await say("publish")
  await expect(prompt).toContainText("Hold V and say “upload”")
  await hold(page, "publish")
  await expect(prompt).toContainText("Upload this to the pull request?")
  await expect(dialog).toBeVisible()
  await say("cancel")
  await expect(prompt).not.toContainText("Upload this to the pull request?")
  await say("cancel")
  await expect(dialog).toHaveCount(0)
  await hold(page, "publish")
  await expect(dialog.getByRole("button", { name: "Upload context", exact: true })).toBeEnabled()
  await hold(page, "publish")
  await expect(prompt).toContainText("Upload this to the pull request?")
  await say("confirm")
  await expect(dialog).toBeVisible()
  await expect(prompt).toContainText("Upload this to the pull request?")
  await hold(page, "confirm")
  await expect(dialog).toHaveCount(0)
  await page.locator(".app-toast").getByRole("button", { name: "Keep in list" }).click()

  // One opened by hand closes the microphone, as before.
  await page.getByRole("button", { name: "Upload context" }).click()
  await expect(dialog).toBeVisible()
  await expect.poll(running).toBe(false)
})

test("zoomed in, every pane is one click away and nothing sticks out", async ({ page }) => {
  await open(page)
  await page.setViewportSize({ width: 480, height: 300 })
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth)
  const pane = (name: string) => page.getByRole("navigation", { name: "Panes" }).getByRole("button", { name }).click()
  await expect(header(page)).toBeVisible()
  expect(await wide()).toBe(false)
  await pane("Brief and comments")
  await chat(page).scrollIntoViewIfNeeded()
  await chat(page).fill("Why?")
  expect(await wide()).toBe(false)
  await pane("Files")
  await page.getByRole("option", { name: /src\/detect\.ts/ }).click()
  await expect(header(page)).toContainText("src/detect.ts")
  await page.keyboard.press("Meta+f")
  await expect(page.getByPlaceholder("Filter files…")).toBeFocused()
  await approve(page).click()
  await expect(page.getByTestId("verdict-bar")).toContainText("Checked")
  // The next size up shows files beside the diff.
  await page.setViewportSize({ width: 720, height: 450 })
  await pane("Diff")
  await expect(header(page)).toBeVisible()
  await expect(page.getByTestId("verdict-bar")).toBeVisible()
  expect(await wide()).toBe(false)
})

test("without permission the microphone stays closed until it is clicked", async ({ page }) => {
  await open(page)
  const hands = page.getByRole("button", { name: "Hands-free" })
  await expect(hands).toHaveAttribute("aria-pressed", "false")
  await expect(page.locator(".mfv-caption")).toHaveCount(0)
  await page.getByRole("button", { name: "Dictate a question" }).click()
  await expect(page.getByRole("button", { name: "Stop dictating" })).toHaveAttribute("data-live", "true")
  await expect(hands).toHaveAttribute("aria-pressed", "true")
})

test("choosing a microphone, and one that is unplugged", async ({ page }) => {
  await open(page, "&mic=granted")
  const device = () => page.evaluate(() => (window as any).__mfVoice.device ?? null)
  const picker = page.getByRole("button", { name: /^Microphone:/ })
  const hands = page.getByRole("button", { name: "Hands-free" })
  await expect(hands).toHaveAttribute("data-live", "true")
  expect(await device()).toBe(null)
  await picker.click()
  await expect(page.getByRole("radio", { name: /System default/ })).toBeChecked()
  await page.getByRole("radio", { name: "Yeti Nano" }).click()
  await expect.poll(device).toBe("usb")
  await expect(picker).toHaveAccessibleName("Microphone: Yeti Nano")

  // The two settings do not undo each other.
  await hands.click()
  await expect(hands).toHaveAttribute("aria-pressed", "false")
  await expect(picker).toHaveAccessibleName("Microphone: Yeti Nano")
  await picker.click()
  await page.getByRole("radio", { name: "MacBook Pro Microphone", exact: true }).click()
  await expect(picker).toHaveAccessibleName("Microphone: MacBook Pro Microphone")
  await expect(hands).toHaveAttribute("aria-pressed", "false")

  await picker.click()
  await page.getByRole("radio", { name: "Yeti Nano" }).click()
  await page.evaluate(() => (window as any).__mfVoice.connected.pop())
  await picker.click()
  await expect(page.getByRole("dialog", { name: "Microphone" })).toContainText("Not connected. Using the system default.")
})

test("a change note survives switching file and back", async ({ page }) => {
  await open(page)
  await verdicts(page)
    .getByRole("button", { name: /^(Request changes|Flag for colleagues)$/ })
    .click()
  await page.getByRole("textbox", { name: /Change request note|Note for colleagues/ }).fill("half written")
  await row(page, "gui/state.ts").click()
  await expect(header(page)).toContainText("gui/state.ts")
  await row(page, "src/reviewer.ts").click()
  await verdicts(page)
    .getByRole("button", { name: /^(Request changes|Flag for colleagues)$/ })
    .click()
  await expect(page.getByRole("textbox", { name: /Change request note|Note for colleagues/ })).toHaveValue("half written")
})

test("the next diff does not take the focus from the chat", async ({ page }) => {
  await open(page)
  // Holds back what waits for the next frame, as a busy computer does.
  await page.evaluate(() => {
    const w = window as any,
      real = w.requestAnimationFrame,
      waiting: FrameRequestCallback[] = []
    w.requestAnimationFrame = (cb: FrameRequestCallback) => -waiting.push(cb)
    w.__frames = () => {
      w.requestAnimationFrame = real
      for (const cb of waiting) cb(performance.now())
    }
  })
  await approve(page).focus()
  await page.keyboard.press("Enter")
  await expect(header(page)).not.toContainText("src/reviewer.ts")
  await expect(page.locator(".app-diff .diff-scroll")).toBeVisible()
  await chat(page).focus()
  await page.evaluate(() => (window as any).__frames())
  await expect(chat(page)).toBeFocused()
})

test("verdict, change request and chat without the mouse", async ({ page }) => {
  await open(page)
  await approve(page).focus()
  await page.keyboard.press("Enter")
  await expect(header(page)).not.toContainText("src/reviewer.ts")
  // Focus moves to the new diff, not to nowhere.
  await expect(page.locator(".app-diff .diff-scroll")).toBeFocused()

  await page.keyboard.press("Meta+Shift+M")
  const note = page.getByRole("textbox", { name: /Change request note|Note for colleagues/ })
  await expect(note).toBeFocused()
  await page.keyboard.type("needs a test")
  await page.keyboard.press("Enter")
  await expect(note).toHaveCount(0)

  await chat(page).focus()
  await page.keyboard.type("What calls this?")
  await page.keyboard.press("Enter")
  await expect(page.locator(".app-chat")).toContainText("What calls this?")
})

test("⌘N and ⌘F act once, from the key or the menu, and add a pull request", async ({ page }) => {
  await open(page)
  const menu = (id: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("mf:menu", { detail })), id)

  await page.keyboard.press("Meta+f")
  await expect(page.getByRole("searchbox", { name: "Filter files" })).toBeFocused()
  await page.keyboard.press("Meta+n")
  await menu("new-pr")
  const url = page.getByRole("textbox", { name: "Pull request URL" })
  await expect(url).toBeFocused()
  await url.fill("https://github.com/owner/repo/pull/7")
  await url.press("Enter")
  await expect(page.locator(".titlebar .title")).toContainText("repo #7")
  await expect(header(page)).toContainText("src/index.ts")
})

test("settings: the real screens, one ⌘, and nothing that pretends to work", async ({ page }) => {
  await open(page)
  await page.keyboard.press("Meta+,")
  const settings = page.getByRole("dialog", { name: "Settings" })
  await expect(settings.getByRole("navigation", { name: "Settings sections" })).toBeVisible()
  for (const [section, gone] of [
    ["GitHub & GitLab", /Sign in|sync/i],
    ["Data & Privacy", /Export…|Import…|Delete/],
    ["General", /Check now|Launch at login|Show menu bar icon/],
  ] as const) {
    await settings.getByRole("button", { name: section }).click()
    await expect(settings.locator(".settings-main .block").first()).toBeVisible()
    await expect(settings.getByRole("button", { name: gone })).toHaveCount(0)
    await expect(settings.getByRole("switch", { name: gone })).toHaveCount(0)
  }
  await page.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)
})

test("the model picker opens from the title bar and pauses autopilot", async ({ page }) => {
  await open(page)
  await autopilot(page).getByRole("button", { name: "Play autopilot" }).click()
  await page.locator(".titlebar").getByRole("button", { name: /model/i }).click()
  await expect(page.getByRole("dialog", { name: "Choose reviewer model" })).toBeVisible()
  await expect(autopilot(page)).toContainText("Paused")
})

test("a new user is taken from the empty window through GitHub, then the model", async ({ page }) => {
  await page.goto("/?mock=new&latency=0")
  const middle = page.getByRole("main")
  const setup = page.getByRole("dialog", { name: "Setup" })
  await expect(middle.getByRole("heading", { name: "Two steps to your first review" })).toBeVisible()
  await expect(middle.getByRole("button", { name: "Review a pull request by link" })).toHaveCount(0)

  // 1. GitHub. The first look finds it signed out, the next one, after the terminal, signed in.
  await middle.getByRole("button", { name: "Connect GitHub or GitLab" }).click()
  await expect(setup).toContainText("Step 1 of 2")
  await expect(setup.getByRole("region", { name: "GitHub" })).toContainText("gh auth login")
  await expect(setup.getByRole("region", { name: "GitLab" })).toContainText("not installed")
  await setup.getByRole("button", { name: "Check again" }).click()
  await expect(setup).toContainText("Signed in as @sam")
  await setup.getByRole("button", { name: "Continue" }).click()

  // 2. The model, on a host that is connected first.
  await expect(setup).toContainText("Step 2 of 2")
  await setup.getByRole("button", { name: /^Claude(?! Code)/ }).click()
  await setup.getByLabel("API key", { exact: true }).fill("test-key")
  await setup.getByRole("button", { name: "Save and continue" }).click()
  await setup.getByRole("radio", { name: /Claude Opus 5\.6/ }).click()
  await setup.getByRole("button", { name: "Finish setup" }).click()

  await expect(setup).toHaveCount(0)
  await expect(middle.getByRole("heading", { name: "Ready for your first pull request" })).toBeVisible()
  await expect(middle).toContainText("claude-opus-5-6")
  await middle.getByRole("button", { name: "Review a pull request by link" }).click()
  await expect(page.getByRole("textbox", { name: "Pull request URL" })).toBeFocused()
})

test("without a model a review still works, and offers the setup's second step", async ({ page }) => {
  await page.goto("/?mock=no-model&latency=0")
  await expect(approve(page)).toBeEnabled()
  // By keyboard: WebKit does not focus a button that is clicked, so there would be nowhere to return to.
  await page.getByRole("button", { name: "Choose a model", exact: true }).press("Enter")
  const setup = page.getByRole("dialog", { name: "Setup" })
  await expect(setup).toContainText("Step 2 of 2")
  await page.keyboard.press("Escape")
  await expect(setup).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Choose a model", exact: true })).toBeFocused()
})

test("empty, offline and failed states", async ({ page }) => {
  await page.goto("/?mock=empty&latency=0")
  await page.getByRole("button", { name: "Review a pull request by link" }).click()
  await expect(page.getByRole("textbox", { name: "Pull request URL" })).toBeFocused()

  await page.goto("/?mock=offline&latency=0")
  await expect(page.locator(".titlebar")).toContainText("Offline, saved copy")

  await page.goto("/?mock=failed&latency=0")
  await expect(page.getByTestId("core-failed")).toBeVisible()
  await page.getByRole("button", { name: "Restart", exact: true }).click()
  await expect(approve(page)).toBeEnabled()
})

test("text pasted right after the add-PR field opens is kept", async ({ page }) => {
  await page.goto("/?mock=empty&latency=0")
  await page.getByRole("button", { name: "Review a pull request by link" }).click()
  await page.keyboard.type("https://github.com/acme/x/pull/5")
  await expect(page.getByRole("textbox", { name: "Pull request URL" })).toHaveValue("https://github.com/acme/x/pull/5")
})

test("autopilot walks every file that needs review, at its real pace, and marks only those", async ({ page }) => {
  test.setTimeout(90_000)
  await page.clock.install()
  await page.goto("/?mock=default&latency=0")
  await page.clock.runFor(1000)
  await expect(approve(page)).toBeEnabled()
  const files = (): Promise<{ path: string; walked: boolean; done: boolean; reviewed: boolean }[]> =>
    page.evaluate(
      async (id) =>
        (await (window as any).__mfMock.call("prs.get", { prId: id })).files.map((f: any) => ({
          path: f.path,
          walked: !f.lowTouch && !f.pureRename,
          reviewed: f.reviewed,
          done: f.reviewed || Boolean(f.verdict && !f.verdictStale),
        })),
      PR,
    )
  const before = await files()
  expect(before.filter((f) => f.walked && !f.done).length).toBeGreaterThan(2)
  await autopilot(page)
    .getByRole("button", { name: /^Play|^Start/ })
    .click()
  const seen = new Set<string>()
  for (let i = 0; i < 200 && (await files()).some((f) => f.walked && !f.done); i++) {
    seen.add((await header(page).textContent())!)
    await page.clock.runFor(5000)
  }
  const after = await files()
  expect(after.filter((f) => f.walked && !f.done)).toEqual([])
  expect(after.filter((f) => !f.walked).map((f) => f.reviewed)).toEqual(before.filter((f) => !f.walked).map((f) => f.reviewed))
  // It ends on the first file it leaves to the person.
  const left = after.filter((f) => !f.walked && !f.done).map((f) => f.path)
  expect(left.length).toBeGreaterThan(0)
  await expect
    .poll(async () => {
      const h = (await header(page).textContent())!
      return left.some((p) => h.includes(p))
    })
    .toBe(true)
  // Each file it marked was on screen.
  for (const f of after.filter((a) => a.reviewed && !before.find((b) => b.path === a.path)!.reviewed))
    expect([...seen].some((h) => h.includes(f.path))).toBe(true)
})

test("the last line of a diff can be scrolled clear of the autopilot bar", async ({ page }) => {
  await page.goto("/?mock=default&latency=0")
  await expect(approve(page)).toBeEnabled()
  const scroller = page.locator(".app-diff .diff-scroll")
  await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await page.waitForTimeout(200)
  const last = await scroller.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return Math.max(...[...range.getClientRects()].map((r) => r.bottom))
  })
  expect(last).toBeLessThanOrEqual((await autopilot(page).boundingBox())!.y)
})

test("⌘K finds files, code, chat and actions, and goes there", async ({ page }) => {
  const errors = await open(page)
  const box = page.getByRole("combobox", { name: /Search files, code/ })
  const active = page.locator('.app-search [aria-selected="true"]')
  await chat(page).fill("half a thought")
  await page.keyboard.press("Meta+k")
  await expect(box).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(box).toBeFocused()
  // Closing gives the keyboard back, and nothing behind it moved.
  await page.keyboard.press("Escape")
  await expect(chat(page)).toBeFocused()
  await expect(chat(page)).toHaveValue("half a thought")
  await chat(page).fill("")

  // A file, by a part of its name.
  await page.keyboard.press("Meta+k")
  await box.fill("detect")
  await expect(active).toContainText("src/detect.ts")
  await page.keyboard.press("Enter")
  await expect(header(page)).toContainText("src/detect.ts")

  // A line of code in another file: the line is on screen and marked.
  // Apart from the last key press, since a menu event right after one is that same press.
  await page.waitForTimeout(450)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("mf:menu", { detail: "search" })))
  await box.fill("renderRemoteDigest(remote)")
  await expect(active).toContainText("src/reviewer.ts")
  await page.keyboard.press("Enter")
  await expect(header(page)).toContainText("src/reviewer.ts")
  const row = page.locator(".app-diff [data-row-index]", { hasText: "renderRemoteDigest(remote)" })
  await expect(row).toBeInViewport()
  await expect(row).toHaveClass(/step|active|hl/)

  // Actions open things. Approving is not in the list.
  await page.getByRole("button", { name: "Search" }).click()
  await box.fill("approve")
  await expect(page.locator(".app-search__group", { hasText: "Actions" })).toHaveCount(0)
  await box.fill("flag this")
  await page.getByRole("option", { name: /Flag this file/ }).click()
  await expect(page.getByRole("textbox", { name: /Note for colleagues/ })).toBeFocused()
  await page.keyboard.press("Meta+k")
  await box.fill("zzzz nothing")
  await expect(page.locator(".app-search__status")).toContainText("No matches")
  await page.keyboard.press("Meta+k")
  await expect(box).toHaveCount(0)
  expect(errors).toEqual([])
})

test("a merged pull request opens by its link and stays open, but no list shows it", async ({ page }) => {
  await open(page)
  await page.keyboard.press("Meta+k")
  const box = page.getByRole("combobox", { name: /Search files, code/ })
  await box.fill("https://github.com/acme/site/pull/80")
  await page.keyboard.press("Enter")
  await expect(page.locator("header")).toContainText("Sample change #80")
  // The list is asked for again whenever the window gets the focus.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  await page.waitForTimeout(300)
  await expect(page.locator("header")).toContainText("Sample change #80")
  await page.keyboard.press("Meta+k")
  await box.fill("Sample change")
  await page.waitForTimeout(600)
  await expect(page.getByRole("option", { name: /Sample change #80/ })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.getByRole("button", { name: "Your pull requests", exact: true }).click()
  const home = page.getByRole("main", { name: "Your pull requests" })
  await expect(home).toContainText("Handle retries")
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/merged-home.png` })
  await expect(home).not.toContainText("Sample change #80")
})

test("⌘K finds pull requests on GitHub and opens one that was not in the app", async ({ page }) => {
  const errors = await open(page)
  const box = page.getByRole("combobox", { name: /Search files, code/ })
  const active = page.locator('.app-search [aria-selected="true"]')
  await page.keyboard.press("Meta+k")
  // The open ones are there before anything is typed, below what is in the app.
  await expect(page.locator(".app-search__group", { hasText: "On Git" })).toHaveText(["On GitHub", "On GitLab"])
  await expect(page.getByRole("option", { name: /Retry-After/ })).toContainText("acme/api #231")
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/find-open.png` })

  await box.fill("sign-up")
  await expect(page.getByRole("option", { name: /Shorten the sign-up form.*Open/ })).toBeVisible()
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/find-typed.png` })
  // One that is in the app is listed once.
  await box.fill("handle retries")
  await expect(page.locator(".app-search__status")).toHaveText("1 result")
  await box.fill("api 231")
  await expect(active).toContainText("Return 429")
  await page.keyboard.press("Enter")
  await expect(box).toHaveCount(0)
  await expect(page.locator(".titlebar .title")).toContainText("api #231")

  // By its address, and one that cannot be opened says so without closing.
  await page.keyboard.press("Meta+k")
  await box.fill("https://github.com/acme/site/pull/88/files")
  await expect(active).toContainText("Open this pull request")
  await page.keyboard.press("Enter")
  await expect(page.locator(".app-search__status")).toContainText("It could not be opened")
  await box.fill("https://github.com/acme/site/pull/88")
  await page.keyboard.press("Enter")
  await expect(page.locator(".titlebar .title")).toContainText("site #88")
  expect(errors).toEqual([])
})

test("⌘K keeps the highlighted result when GitHub answers late, and works without GitHub", async ({ page }) => {
  await open(page)
  await page.evaluate(() => {
    const mock = (window as any).__mfMock
    const call = mock.call.bind(mock)
    mock.call = async (m: string, p: any) => (m === "prs.find" && p.query && (await new Promise((r) => setTimeout(r, 900))), call(m, p))
  })
  const box = page.getByRole("combobox", { name: /Search files, code/ })
  const active = page.locator('.app-search [aria-selected="true"]')
  await page.keyboard.press("Meta+k")
  await box.fill("return")
  await expect(active).toContainText("return")
  const before = await active.textContent()
  await expect(page.getByRole("option", { name: /Return 429/ })).toBeVisible()
  await expect(active).toHaveText(before!)

  await page.goto("/?mock=offline&latency=0")
  await page.locator(".titlebar").waitFor()
  await page.keyboard.press("Meta+k")
  await box.fill("settings")
  await expect(page.locator(".app-search__status")).toContainText("could not be searched online")
  await expect(active).toContainText(/Settings|Models/)
})

test("the brief, the comments and the chat are separate tabs, with the field to ask in under each", async ({ page }) => {
  await open(page)
  const right = page.locator(".review-right")
  const tab = (name: RegExp) => right.getByRole("tab", { name })
  await expect(tab(/Brief/)).toHaveAttribute("aria-selected", "true")
  await expect(right.getByRole("log")).toHaveCount(0)

  // Asking shows the answer; the next file starts on its brief.
  await right.getByRole("textbox").fill("Is this safe?")
  await page.keyboard.press("Enter")
  await expect(tab(/Chat/)).toHaveAttribute("aria-selected", "true")
  await expect(right.getByRole("log")).toContainText("Is this safe?")
  // What the model thought is one line once it answers, and opens again.
  const thought = right.getByRole("button", { name: /^Thought for \d+/ }).last()
  await expect(thought).toHaveAttribute("aria-expanded", "false")
  await thought.click()
  await expect(right.locator(".mfc-thinking__text")).toContainText("The diff and the session that wrote it")
  // The bubble counts every message in the tab.
  await expect.poll(async () => Number(await right.locator(".app-count").innerText())).toBe(await right.getByRole("article").count())
  await expect(page.locator(".app-brief")).toHaveCount(0)
  await page.getByRole("option", { name: /src\/detect\.ts/ }).click()
  await expect(tab(/Brief/)).toHaveAttribute("aria-selected", "true")
  await expect(right.getByRole("textbox")).toBeVisible()

  // What the author flagged is a comment, and the tab says it is there.
  await page.keyboard.press("Meta+k")
  await page.getByRole("combobox").fill("412")
  await page.getByRole("option", { name: /412/ }).first().click()
  await page.getByRole("option", { name: /queue\.ts/ }).click()
  await expect(tab(/Comments.*2.*flagged by the author/)).toBeVisible()
  await tab(/Comments/).click()
  await expect(right.getByRole("region", { name: "Comments on this file" })).toContainText("Is it safe to retry a delivery that timed out?")
  await expect(right.getByRole("log")).toHaveCount(0)
})

test("vim keys move through the lines, the files and the steps, and stay out of text fields", async ({ page }) => {
  const errors = await open(page)
  const cursor = page.locator(".app-diff .at")
  const press = async (...keys: string[]) => {
    for (const key of keys) await page.keyboard.press(key)
  }

  // The cursor starts at the step on screen, stays in view, and is said.
  await expect(cursor).toHaveCount(0)
  await press("j")
  await expect(cursor).toBeInViewport()
  await press("G")
  const last = await cursor.getAttribute("data-row-index")
  await expect(cursor).toBeInViewport({ ratio: 1 })
  // Not under the autopilot bar.
  const bar = (await autopilot(page).boundingBox())!
  const line = (await cursor.boundingBox())!
  expect(line.y + line.height).toBeLessThanOrEqual(bar.y)
  await press("k")
  expect(await cursor.getAttribute("data-row-index")).not.toBe(last)
  await press("g", "g")
  await expect(cursor).toHaveClass(/hunk-head/)
  await press("]", "c")
  await expect(cursor).toHaveClass(/\b(add|del)\b/)
  await press("Control+d", "Control+u")
  await expect(cursor).toBeInViewport()

  // Steps, tabs and files.
  await press("n")
  await expect(page.locator('.app-brief [aria-current="step"]')).toContainText("Switch the reviewer model")
  await press("c")
  await expect(page.getByRole("tab", { name: /Comments/ })).toHaveAttribute("aria-selected", "true")
  await press("t")
  await expect(page.getByRole("tab", { name: /Chat/ })).toHaveAttribute("aria-selected", "true")
  // The space bar is autopilot's, also right after a click on a file.
  await press("Space")
  await expect(page.getByRole("button", { name: "Pause autopilot" })).toBeVisible()
  await press("Space")
  await expect(page.getByRole("button", { name: "Play autopilot" })).toBeVisible()
  const before = await header(page).textContent()
  await press("Shift+J")
  await expect(header(page)).not.toHaveText(before!)
  // From the file list too, after which j is the diff's again.
  await row(page, "src/reviewer.ts").click()
  await press("Shift+J", "j")
  await expect(header(page)).toContainText("src/prereview.ts")
  await expect(cursor).toHaveCount(1)

  // Typing is typing. Escape gives the keys back.
  await press("i")
  await expect(chat(page)).toBeFocused()
  await page.keyboard.type("jump Jp?/")
  await expect(chat(page)).toHaveValue("jump Jp?/")
  await expect(header(page)).toContainText("src/prereview.ts")
  await press("Escape")
  await expect(page.locator(".app-diff .diff-scroll")).toBeFocused()
  await press("Shift+T")
  await expect(chat(page)).toBeFocused()
  // The T itself is not typed, and what was typed is still there.
  await expect(chat(page)).toHaveValue("jump Jp?/")
  await press("Escape")
  await expect(page.locator(".app-diff .diff-scroll")).toBeFocused()

  // The list of keys, over which none of them work.
  await press("?")
  const list = page.getByRole("dialog", { name: "Keyboard shortcuts" })
  await expect(list).toContainText("Next, previous change")
  await press("Shift+J")
  await expect(header(page)).toContainText("src/prereview.ts")
  await press("Escape")
  await expect(list).toHaveCount(0)

  // None of this decided anything.
  expect((await stored(page)).filter((f) => f.path === "src/reviewer.ts" && f.verdict)).toEqual([])
  expect(errors).toEqual([])
})

test("the foot of the diff names who last changed the selected lines", async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).opened = []
    window.open = (url) => ((window as any).opened.push(String(url)), null)
  })
  const errors = await open(page)
  const bar = page.getByRole("contentinfo", { name: "Blame" })
  const lines = page.locator(".app-diff .dline")
  await expect(bar).toContainText("to see who last changed it")
  // Autopilot sits above it.
  const [pilot, foot] = [(await autopilot(page).boundingBox())!, (await bar.boundingBox())!]
  expect(pilot.y + pilot.height).toBeLessThanOrEqual(foot.y)

  await page.keyboard.press("]")
  await page.keyboard.press("c")
  await expect(bar).toContainText("Removed line 214")
  await page.keyboard.press("j")
  await page.keyboard.press("j")
  await expect(bar).toContainText("Line 214")
  await expect(bar).toContainText("Let people switch the reviewer model")
  await bar.getByRole("button", { name: /Let people switch/ }).click()
  expect(await page.evaluate(() => (window as any).opened)).toEqual([expect.stringMatching(/\/commit\/[0-9a-f]{40}$/)])

  await lines.nth(1).click()
  await expect(page.locator(".dline.picked")).toHaveCount(0)
  await lines.nth(6).click({ modifiers: ["Shift"] })
  await expect(page.locator(".dline.picked")).toHaveCount(6)
  await expect(bar).toContainText(/Lines \d+–\d+/)
  await bar.getByRole("button", { name: /more$/ }).click()
  await expect(page.getByRole("dialog", { name: "Commits that changed these lines" }).getByRole("button")).not.toHaveCount(1)
  await page.keyboard.press("Escape")

  await lines.nth(2).click()
  await page.keyboard.press("Shift+V")
  await page.keyboard.press("j")
  await page.keyboard.press("j")
  await expect(page.locator(".dline.picked")).toHaveCount(3)
  await page.keyboard.press("Escape")
  await expect(page.locator(".dline.picked")).toHaveCount(0)

  // Dragging over text.
  const [a, b] = [(await lines.nth(1).locator(".code").boundingBox())!, (await lines.nth(3).locator(".code").boundingBox())!]
  await page.mouse.move(a.x + 20, a.y + 10)
  await page.mouse.down()
  await page.mouse.move(b.x + 60, b.y + 10, { steps: 4 })
  await page.mouse.up()
  await expect(page.locator(".dline.picked")).toHaveCount(3)
  expect(errors).toEqual([])
})

test("o opens the line and O the file on GitHub", async ({ page }) => {
  await page.addInitScript(() => {
    ;(window as any).opened = []
    window.open = (url) => ((window as any).opened.push(String(url)), null)
  })
  await open(page)
  const opened = () => page.evaluate(() => (window as any).opened as string[])
  await page.keyboard.press("]")
  await page.keyboard.press("c")
  await page.keyboard.press("o")
  await page.keyboard.press("j")
  await page.keyboard.press("j")
  await page.keyboard.press("o")
  await page.keyboard.press("Shift+O")
  await expect.poll(opened).toHaveLength(3)
  const [removed, added, file] = await opened()
  // A removed line is only in the changes, the others in the file.
  expect(removed).toMatch(/\/acme\/meatfirewall\/pull\/1\/files#diff-[0-9a-f]{64}L214$/)
  expect(added).toMatch(/\/acme\/meatfirewall\/blob\/[0-9a-f]+\/src\/reviewer\.ts#L214$/)
  expect(file).toBe(added!.replace("#L214", ""))
  await page.keyboard.press("Meta+k")
  await page.getByRole("combobox").fill("open this file")
  await page.keyboard.press("Enter")
  await expect.poll(opened).toHaveLength(4)
})

test("vim keys move between chunks, and can be switched off", async ({ page }) => {
  await page.goto("/?mock=large&latency=0")
  const current = page.locator(".chunk-card.current")
  await expect(current).toHaveAttribute("data-chunk-index", "3")
  await page.keyboard.press("]")
  await page.keyboard.press("]")
  await expect(current).toHaveAttribute("data-chunk-index", "4")
  await page.keyboard.press("j")
  await expect(current.locator(".at")).toBeInViewport()
  await page.keyboard.press("[")
  await page.keyboard.press("[")
  await expect(current).toHaveAttribute("data-chunk-index", "3")

  await page.keyboard.press("Meta+,")
  await page.getByRole("navigation").getByText("General").first().click()
  const toggle = page.getByRole("switch", { name: "Single-letter shortcuts" })
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await page.getByRole("button", { name: /Back to review/ }).click()
  await page.keyboard.press("]")
  await page.keyboard.press("]")
  await page.keyboard.press("j")
  await expect(current).toHaveAttribute("data-chunk-index", "3")
  await expect(page.locator(".app-diff .at")).toHaveCount(0)
  // The list is still there, by way of the search.
  await page.keyboard.press("Meta+k")
  await page.getByRole("combobox").fill("shortcuts")
  await page.keyboard.press("Enter")
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toContainText("can be turned on in Settings")
})

test("⇧⌘A approves the file on screen, and only that one", async ({ page }) => {
  await open(page)
  await expect(header(page)).toContainText("src/reviewer.ts")
  const decided = async () => (await stored(page)).filter((f) => f.verdict === "approved").map((f) => f.path)
  const before = await decided()
  expect(before).not.toContain("src/reviewer.ts")
  await page.waitForTimeout(1100)
  await page.keyboard.press("Meta+Shift+a")
  await expect(header(page)).toContainText("src/prereview.ts")
  await expect(approve(page)).toBeEnabled()
  // Pressed again too soon: the next file has only just appeared.
  await page.keyboard.press("Meta+Shift+a")
  await page.waitForTimeout(300)
  await expect(header(page)).toContainText("src/prereview.ts")
  expect((await decided()).sort()).toEqual([...before, "src/reviewer.ts"].sort())

  // Not from under a dialog.
  await page.waitForTimeout(1000)
  await page.keyboard.press("?")
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible()
  await page.keyboard.press("Meta+Shift+a")
  await page.waitForTimeout(300)
  expect(await decided()).toHaveLength(before.length + 1)
})

test("a downloaded update waits for the person, and says when it cannot be installed", async ({ page }) => {
  await open(page, "&update=0.2.0")
  const update = page.getByRole("button", { name: "Restart to update" })
  await expect(update).toHaveCount(0)
  await page.keyboard.press("Meta+,")
  await page.getByRole("button", { name: "General" }).click()
  await page.getByRole("button", { name: "Check now" }).click()
  await expect(page.getByText("Version 0.2.0 is downloaded")).toBeVisible()
  if (process.env.LOOK) await page.screenshot({ path: `${process.env.LOOK}/l.png`, scale: "css" })
  await page.getByRole("button", { name: /Back to review/ }).click()
  expect(await page.evaluate(() => (window as any).__mfInstalled)).toBeUndefined()
  await expect(update).toBeVisible()
  // Beside "Check now" too.
  await page.keyboard.press("Meta+,")
  await page.getByRole("button", { name: "General" }).click()
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Restart to update" }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__mfInstalled)).toBe("0.2.0")

  await open(page, "&update=fails")
  await page.keyboard.press("Meta+,")
  await page.getByRole("button", { name: "General" }).click()
  await page.getByRole("button", { name: "Check now" }).click()
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Restart to update" }).click()
  await expect(page.getByText("The update could not be installed.")).toBeVisible()
  if (process.env.LOOK) await page.screenshot({ path: `${process.env.LOOK}/m.png`, scale: "css" })
  await page.getByRole("button", { name: /Back to review/ }).click()
  await expect(page.getByRole("button", { name: "Update failed. Try again" })).toBeEnabled()
})

test("closing a PR takes it off the list, and Undo brings it back as it was", async ({ page }) => {
  await open(page)
  const trigger = page.getByRole("button", { name: "Select pull request" })
  const count = async () => /Checked \d+ of \d+/.exec((await verdicts(page).textContent())!)![0]
  const before = await count()
  await approve(page).click()
  await expect.poll(count).not.toBe(before)
  const after = await count()
  await trigger.click()
  const list = page.getByRole("dialog", { name: "Pull requests" })
  await expect(list).toContainText("Assigned to you")
  await expect(list).toContainText("Opened by you")
  await list.getByRole("button", { name: "Remove worker #412 from the list" }).click()
  await expect(list.getByRole("option", { name: /^Handle retries/ })).toHaveCount(0)
  await page.keyboard.press("Escape")

  await page.getByRole("button", { name: "More" }).click()
  await page.getByRole("button", { name: /^Remove this one from the list/ }).click()
  // That was the last one.
  await expect(verdicts(page)).toHaveCount(0)
  await page.locator(".app-toast").getByRole("button", { name: "Undo" }).click()
  await expect(page.locator(".titlebar .title")).toContainText("meatfirewall #1")
  await expect.poll(count).toBe(after)
})

test("once the context is uploaded, the PR leaves the list, and the footer offers it for one that was kept", async ({ page }) => {
  await open(page)
  await approveTheRest(page)
  await expect(verdicts(page).getByRole("button", { name: "Remove from list" })).toHaveCount(0)
  await page.getByRole("button", { name: "Upload context" }).click()
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^(Upload|Update) context$/ })
    .click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(page.locator(".app-toast")).toContainText("Uploaded meatfirewall #1")
  await expect(page.locator(".titlebar .title")).not.toContainText("meatfirewall #1")
  await page.locator(".app-toast").getByRole("button", { name: "Keep in list" }).click()
  await expect(page.locator(".titlebar .title")).toContainText("meatfirewall #1")
  await verdicts(page).getByRole("button", { name: "Remove from list" }).click()
  await expect(page.locator(".titlebar .title")).not.toContainText("meatfirewall #1")
})

test("the first time, the list opens with how a review works, and nothing is opened unasked", async ({ page }) => {
  await page.goto("/?mock=first-run&latency=0")
  const home = page.getByRole("main", { name: "Your pull requests" })
  await expect(home.getByRole("region", { name: "How a review works" })).toBeVisible()
  await expect(verdicts(page)).toHaveCount(0)
  await home.getByRole("button", { name: "Got it" }).click()
  await expect(home.getByRole("region", { name: "How a review works" })).toHaveCount(0)
  await expect(verdicts(page)).toHaveCount(0)

  await home.getByRole("button", { name: /^Session-aware/ }).click()
  await expect(home).toHaveCount(0)
  await expect(approve(page)).toBeEnabled()

  // The logo leads back, and to the review again. Keys for the review do nothing meanwhile.
  const logo = page.getByRole("button", { name: "Your pull requests", exact: true })
  const before = await header(page).textContent()
  await logo.click()
  await expect(home).toBeVisible()
  await page.keyboard.press("n")
  await page.keyboard.press("Space")
  await logo.click()
  await expect(home).toHaveCount(0)
  await expect(header(page)).toHaveText(before!)
  await expect(autopilot(page).getByRole("button", { name: "Play autopilot" })).toBeVisible()
})

test("a pull request can be removed from the home list, also the open one", async ({ page }) => {
  await open(page)
  await page.getByRole("button", { name: "Your pull requests" }).click()
  const home = page.getByRole("main", { name: "Your pull requests" })
  await home.getByRole("button", { name: "Remove meatfirewall #1 from the list" }).click()
  await expect(home.getByRole("region", { name: "Opened by you" })).toHaveCount(0)
  // Still open on GitHub, so it can be added again.
  await expect(home.getByRole("region", { name: "Available to add" })).toContainText("Session-aware")
  await expect(home.getByRole("button", { name: /^Handle retries/ })).toBeVisible()
  await page.locator(".app-toast").getByRole("button", { name: "Undo" }).click()
  await expect(home.getByRole("region", { name: "Opened by you" })).toContainText("Session-aware")
})

test("the side panels hide, come back when needed, and keep their width", async ({ page }) => {
  await open(page)
  const files = page.locator(".review-left"),
    brief = page.locator(".review-right")
  await page.getByRole("button", { name: "Hide the file list" }).click()
  await expect(files).toBeHidden()
  await page.keyboard.press("Shift+Meta+b")
  await expect(brief).toBeHidden()
  // Asking needs the chat, which is in the brief.
  await page.keyboard.press("i")
  await expect(brief).toBeVisible()
  await expect(chat(page)).toBeFocused()
  await page.keyboard.press("Escape")
  await page.keyboard.press("Meta+b")
  await expect(files).toBeVisible()

  const edge = page.getByRole("separator", { name: "Width of the file list" })
  const width = async () => Math.round((await files.boundingBox())!.width)
  const normal = await width()
  await edge.press("ArrowRight")
  await expect.poll(width).toBe(normal + 16)
  const at = (await edge.boundingBox())!
  await page.mouse.move(at.x + 4, 300)
  await page.mouse.down()
  await page.mouse.move(at.x + 54, 300, { steps: 4 })
  await page.mouse.up()
  await expect.poll(width).toBeGreaterThan(normal + 55)
  const wide = await width()
  await page.reload()
  await expect(approve(page)).toBeEnabled()
  expect(await width()).toBe(wide)
  await edge.dblclick()
  await expect.poll(width).toBe(normal)
})

test("a concern leads to its lines, until the walkthrough goes on", async ({ page }) => {
  await open(page)
  await row(page, "src/reviewer.ts").click()
  const diff = page.locator(".app-diff")
  await page.getByRole("button", { name: "Show concern 1 in the diff" }).click()
  await expect(diff).toHaveAttribute("data-mark", "concern")
  await expect(diff.locator('[data-highlighted="true"]').first()).toBeInViewport()
  await autopilot(page).getByRole("button", { name: "Next step" }).click()
  await expect(diff).not.toHaveAttribute("data-mark", "concern")
})

test("while GitHub is still being asked, the window says so and does not start the setup", async ({ page }) => {
  await page.goto("/?mock=checking&latency=0")
  await expect(page.getByText("Looking for your pull requests…")).toBeVisible()
  await expect(page.getByRole("heading", { name: /first review|first pull request/ })).toHaveCount(0)
})

test("Back returns from a search to the same lines, and across pull requests", async ({ page }) => {
  await open(page)
  const back = page.locator(".app-back")
  await expect(back).toHaveCount(0)
  await row(page, "gui/state.ts").click()
  await expect(header(page)).toContainText("gui/state.ts")
  const scroll = page.locator(".app-diff .diff-scroll").first()
  await expect(approve(page)).toBeEnabled()
  await scroll.evaluate((el) => (el.scrollTop = 900))
  const top = await scroll.evaluate((el) => el.scrollTop)
  expect(top).toBeGreaterThan(200)

  const search = async (text: string) => {
    await page.keyboard.press("Meta+k")
    await page.keyboard.type(text)
  }
  await search("tokenize(command)")
  await page
    .getByRole("dialog")
    .getByRole("option", { name: /tokenize/ })
    .first()
    .click()
  await expect(header(page)).toContainText("src/detect.ts")
  await page.getByRole("button", { name: "Back to gui/state.ts" }).click()
  await expect(header(page)).toContainText("gui/state.ts")
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(top)

  await search("Handle retries")
  await page
    .getByRole("dialog")
    .getByRole("option", { name: /Handle retries/ })
    .first()
    .click()
  await expect(page.locator(".titlebar .title")).toContainText("worker #412")
  await page.keyboard.press("Meta+[")
  await expect(page.locator(".titlebar .title")).toContainText("meatfirewall #1")
  await expect(header(page)).toContainText("gui/state.ts")
})

test("an agent's chip says what it was asked, and narrows the list to its files", async ({ page }) => {
  await open(page)
  await row(page, "src/reviewer.ts").click()
  const all = await page.getByRole("option").count()
  await page.getByRole("button", { name: /^OpenCode, 1 edit/ }).click()
  const details = page.getByRole("dialog", { name: "OpenCode session" })
  await expect(details).toContainText("review large files diff by diff")
  await expect(details).toBeInViewport({ ratio: 1 })
  await details.getByRole("button", { name: "Show only its files" }).click()
  await expect(details).toHaveCount(0)
  await expect(page.getByText(/^Edited by OpenCode: \d+ files$/)).toBeVisible()
  await expect(row(page, "src/reviewer.ts")).toBeVisible()
  await expect(row(page, "gui/state.ts")).toHaveCount(0)
  await page.getByRole("button", { name: "Show all" }).click()
  await expect(page.getByRole("option")).toHaveCount(all)
})

test("autopilot shows no countdown before it is started, and the last file says what comes next", async ({ page }) => {
  await open(page)
  await expect(autopilot(page)).toContainText("Scrolls you through the changes")
  await expect(autopilot(page).getByRole("progressbar")).toHaveCount(0)
  await autopilot(page).getByRole("button", { name: "Play autopilot" }).click()
  await expect(autopilot(page).getByRole("progressbar")).toBeVisible()
  await page.keyboard.press("Space")
  await expect(verdicts(page)).not.toContainText("files are checked")
  await approveTheRest(page)
  await expect(verdicts(page)).toContainText("All 7 files are checked")
  await expect(verdicts(page)).toContainText("Upload the context")
})

test("a link can be added from the menu, straight into the field", async ({ page }) => {
  await open(page)
  await page.getByRole("button", { name: "More" }).click()
  await page.getByRole("button", { name: /^Review another by link/ }).click()
  await expect(page.getByRole("textbox", { name: "Pull request URL" })).toBeFocused()
})

/** Changes settings the way another part of the app would, and has the window read them again. */
const configure = (page: Page, patch: Record<string, unknown>) =>
  page.evaluate(async (patch) => {
    const mock = (window as any).__mfMock
    await mock.call("connections.save", { name: "Claude Code", kind: "cli", presetId: "claude-code", baseUrl: "" })
    const { connections } = await mock.call("connections.list", {})
    const agent = { connectionId: connections.at(-1).id, modelId: "opus" }
    await mock.call("settings.update", { patch: JSON.parse(JSON.stringify(patch).replaceAll('"AGENT"', JSON.stringify(agent))) })
    await mock.call("connections.save", { name: "Again", kind: "openai-compatible", presetId: "custom", baseUrl: "http://127.0.0.1:1/v1" })
  }, patch)

test("one model writes the briefs and another one answers", async ({ page }) => {
  const errors = await open(page)
  await configure(page, { reviewerModel: "AGENT" })
  await expect(page.getByText("Claude Code only writes briefs, so chat and voice are off.")).toBeVisible()
  await expect(chat(page)).toHaveCount(0)

  await page.getByRole("button", { name: "Choose a chat model" }).click()
  await page.getByRole("button", { name: "Chat model: Same as the reviewer model" }).click()
  const picker = page.getByRole("dialog", { name: "Choose chat model" })
  await expect(picker.getByRole("radio", { name: /DeepSeek/ }).first()).toBeVisible()
  await expect(picker.getByText("Claude Code")).toHaveCount(0)
  await picker
    .getByRole("radio", { name: /DeepSeek/ })
    .first()
    .click()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("button", { name: /^Chat model: DeepSeek/ })).toBeVisible()
  await expect(page.getByRole("button", { name: /^Reviewer model: Claude Opus/ }).last()).toBeVisible()
  await page.keyboard.press("Escape")

  await chat(page).fill("Why?")
  await chat(page).press("Enter")
  await expect(page.getByRole("tab", { name: /^Chat/, selected: true })).toBeVisible()
  const used = await page.evaluate(async (prId) => (await (window as any).__mfMock.call("prs.get", { prId })).pr.reviewModel?.modelId, PR)
  expect(used).not.toMatch(/deepseek/i)
  expect(errors).toEqual([])
})

test("autopilot can be turned off in the settings", async ({ page }) => {
  const errors = await open(page)
  await expect(autopilot(page)).toBeVisible()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Review", exact: true }).click()
  await page.getByRole("switch", { name: "Use autopilot" }).click()
  await expect(page.getByText("Base time per file")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(autopilot(page)).toHaveCount(0)
  await chat(page).fill("start autopilot")
  await chat(page).press("Enter")
  await expect(page.getByText("Autopilot is turned off in Settings, under Review.")).toBeVisible()
  expect(errors).toEqual([])
})

test("a very long note leaves the file list and the buttons in the window", async ({ page }) => {
  await open(page)
  await verdicts(page)
    .getByRole("button", { name: /^(Request changes|Flag for colleagues)$/ })
    .click()
  await verdicts(page)
    .getByRole("textbox")
    .fill("This part needs another look. ".repeat(200) + "x".repeat(500))
  const path = await header(page).locator(".path").textContent()
  await verdicts(page).getByRole("textbox").press("Enter")
  await expect(verdicts(page).getByRole("textbox")).toHaveCount(0)
  await row(page, path!.trim()).click()
  await expect(verdicts(page).getByRole("button", { name: "Edit" })).toBeVisible()
  await expect(verdicts(page).locator(".mf-verdicts__note-text")).toBeInViewport({ ratio: 1 })
  expect((await verdicts(page).boundingBox())!.height).toBeLessThan(300)
  await expect(verdicts(page).locator("[data-voice=open-submit]")).toBeInViewport({ ratio: 1 })
})

test("nothing in the model list is wider than the list", async ({ page }) => {
  await open(page)
  await page.getByRole("button", { name: /^Reviewer model:/ }).click()
  const list = page.locator(".mf-mp-scroll")
  await expect(list.getByRole("radiogroup", { name: /^Effort level/ })).toBeVisible()
  expect(await list.evaluate((el) => [el, ...el.querySelectorAll(".mf-seg")].every((e) => e.scrollWidth <= e.clientWidth))).toBe(true)
  const [box, effort] = [await list.boundingBox(), await list.locator(".mf-seg").boundingBox()]
  expect(effort!.x + effort!.width).toBeLessThanOrEqual(box!.x + box!.width)
})

test("a warning with buttons keeps its text readable in the narrow pane", async ({ page }) => {
  await page.goto("/?mock=large&latency=0")
  await approve(page).click()
  const banner = verdicts(page).locator(".mf-banner").filter({ hasText: "unread" })
  await expect(banner.getByRole("button", { name: /anyway$/ })).toBeInViewport({ ratio: 1 })
  const [text, buttons, box] = await Promise.all(
    [banner.locator(".mf-banner__body"), banner.locator(".mf-banner__actions"), banner].map((l) => l.boundingBox()),
  )
  expect(text!.width).toBeGreaterThan(180)
  expect(buttons!.y).toBeGreaterThanOrEqual(text!.y + text!.height)
  expect(box!.height).toBeLessThan(150)
  if (process.env.LOOK) await page.screenshot({ path: `${process.env.LOOK}/n.png`, scale: "css" })
})

test("Escape in the chat field goes to the diff while an answer runs, and with the letter keys off", async ({ page }) => {
  await page.goto("/?mock=default&latency=60")
  const diffLines = page.locator(".app-diff .diff-scroll")
  await expect(diffLines).toBeVisible()
  await chat(page).fill("Why this change?")
  await page.keyboard.press("Enter")
  const stop = page.getByRole("button", { name: "Stop the reviewer" })
  await expect(stop).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(diffLines).toBeFocused()
  await expect(stop).toHaveCount(0, { timeout: 15_000 })
  await expect(page.getByText("Stopped", { exact: true })).toHaveCount(0)

  // A narrow window shows the chat in place of the diff.
  await page.setViewportSize({ width: 960, height: 600 })
  await page.keyboard.press("Shift+T")
  await expect(chat(page)).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(diffLines).toBeFocused()
  await page.setViewportSize({ width: 1440, height: 900 })

  await page.keyboard.press("Meta+,")
  await page.getByRole("button", { name: "General" }).click()
  await page.getByRole("switch", { name: "Single-letter shortcuts" }).click()
  await page.getByRole("button", { name: /Back to review/ }).click()
  await chat(page).click()
  await page.keyboard.press("Escape")
  await expect(diffLines).toBeFocused()
  // The window reads its settings again on the way back, so the keys go off a moment later.
  await expect(async () => {
    await diffLines.focus()
    await page.keyboard.press("Shift+T")
    await expect(chat(page)).not.toBeFocused({ timeout: 200 })
  }).toPass({ timeout: 5_000 })
})

test("r marks the chunk on screen reviewed and goes to the next", async ({ page }) => {
  await page.goto("/?mock=large&latency=0")
  const card = (n: number) => page.getByTestId(`chunk-card-${n - 1}`)
  await expect(card(4)).toHaveClass(/current/)
  await page.keyboard.press("r")
  await expect(card(4)).toHaveAttribute("data-reviewed", "true")
  await expect(card(5)).toHaveClass(/current/)
  // Typed in the chat, it is a letter.
  await page.keyboard.press("Shift+T")
  await page.keyboard.type("r")
  await expect(chat(page)).toHaveValue("r")
  await page.keyboard.press("Escape")
  await expect(card(5)).toHaveAttribute("data-reviewed", "false")
  await page.keyboard.press("r")
  await expect(card(5)).toHaveAttribute("data-reviewed", "true")
  // From a title too, where the focus goes along.
  await card(6)
    .getByRole("button", { name: /^Chunk 6/ })
    .focus()
  await page.keyboard.press("r")
  await expect(card(7).getByRole("button", { name: /^Chunk 7/ })).toBeFocused()
  await page.keyboard.press("r")
  await page.keyboard.press("r")
  await expect(page.getByText("8 of 8 chunks reviewed")).toBeVisible()
  // The file itself is still the person's to decide.
  await expect(approve(page)).toHaveAttribute("aria-pressed", "false")
})

test("a long path stays inside its box in Settings", async ({ page }) => {
  await open(page)
  await page.keyboard.press("Meta+,")
  await page.getByRole("button", { name: "General" }).click()
  const card = page.locator('[data-tool="claude"]')
  const long = `/Users/sam/${"averylongfoldername/".repeat(6)}node_modules/.bin/claude`
  await card.locator("code").evaluate((e, text) => (e.textContent = text), long)
  const logs = page.locator(".mf-field-row__help", { hasText: "with secrets removed" })
  await logs.evaluate((e, text) => (e.textContent = `${text.repeat(3)}, with secrets removed`), long)
  for (const el of [card.locator("code"), logs]) {
    const fits = await el.evaluate(
      (e) => e.getBoundingClientRect().right <= e.closest(".settings-item-card, .mf-field-row")!.getBoundingClientRect().right,
    )
    expect(fits).toBe(true)
  }
  if (process.env.LOOK) await page.screenshot({ path: `${process.env.LOOK}/o.png`, scale: "css" })
})

test("n after the last step approves the file and opens the next at its first step", async ({ page }) => {
  await open(page)
  await expect(header(page)).toContainText("src/reviewer.ts")
  const step = page.locator('.app-brief [aria-current="step"]')
  const verdictOf = async (path: string) => (await stored(page)).find((f) => f.path === path)?.verdict
  const first = await step.textContent()
  const toLastStep = async () => {
    for (let i = 0; i < 20; i++) {
      const before = await step.textContent()
      if (await step.evaluate((el) => !el.parentElement!.nextElementSibling)) return
      await page.keyboard.press("n")
      await expect(step).not.toHaveText(before!)
    }
  }
  await toLastStep()
  expect(await step.textContent()).not.toBe(first)
  expect(await verdictOf("src/reviewer.ts")).toBeNull()

  // Asked for in the chat it only says so: that may come from the model.
  await chat(page).fill("next step")
  await chat(page).press("Enter")
  await expect(page.locator(".app-chat")).toContainText("This is the last step.")
  await chat(page).press("Escape")
  expect(await verdictOf("src/reviewer.ts")).toBeNull()

  await page.waitForTimeout(1100)
  await page.keyboard.press("n")
  await expect(header(page)).toContainText("src/prereview.ts")
  expect(await verdictOf("src/reviewer.ts")).toBe("approved")
  await page.keyboard.press("b")
  await expect(step).toHaveCount(1)
  expect(await step.evaluate((el) => !el.parentElement!.previousElementSibling)).toBe(true)

  // Requested changes are kept.
  await verdicts(page)
    .getByRole("button", { name: /^(Request changes|Flag for colleagues)$/ })
    .click()
  const note = page.getByRole("textbox", { name: /for src\/prereview\.ts/ })
  await note.fill("Keep the fallback.")
  await note.press("Enter")
  await expect(header(page)).not.toContainText("src/prereview.ts")
  await row(page, "src/prereview.ts").click()
  await expect(header(page)).toContainText("src/prereview.ts")
  await expect(verdicts(page)).toContainText("Keep the fallback.")
  await toLastStep()
  await page.waitForTimeout(1100)
  await page.keyboard.press("n")
  await expect(header(page)).not.toContainText("src/prereview.ts")
  expect(await verdictOf("src/prereview.ts")).toBe("changes")
})

test("n reads a large file chunk by chunk, and approves it after the last", async ({ page }) => {
  await open(page)
  await row(page, "src/chunks.ts").click()
  await expect(header(page)).toContainText("src/chunks.ts")
  await expect(approve(page)).toBeEnabled()
  await page.waitForTimeout(1100)
  const verdict = async () => (await stored(page)).find((f) => f.path === "src/chunks.ts")?.verdict
  for (let i = 0; i < 60 && (await header(page).textContent())?.includes("src/chunks.ts"); i++) {
    expect(await verdict()).toBeNull()
    await page.keyboard.press("n")
    await page.waitForTimeout(150)
  }
  await expect(header(page)).not.toContainText("src/chunks.ts")
  expect(await verdict()).toBe("approved")
  await expect(verdicts(page).getByRole("button", { name: /anyway$/ })).toHaveCount(0)
})
