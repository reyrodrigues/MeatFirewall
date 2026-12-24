import { describe, expect, test } from "vitest"
import {
  AppError,
  brief as briefSchema,
  events,
  isLargeFile,
  methods,
  type EventName,
  type Input,
  type Method,
  type Output,
} from "@meatfirewall/shared"
import { countLines } from "./diff.ts"
import { createMockCore, SCENARIOS, type MockCore, type MockOptions } from "./index.ts"

const MAIN = "acme-meatfirewall-1"
const WORKER = "acme-worker-412"

function setup(options: MockOptions = {}) {
  const core = createMockCore({ latencyMs: 0, ...options })
  const called = new Set<string>()
  const seen: { name: EventName; payload: unknown }[] = []
  for (const name of Object.keys(events) as EventName[]) core.on(name, (payload) => void seen.push({ name, payload }))
  /** Calls and checks the answer against the contract, with nothing extra or missing. */
  const call = async <M extends Method>(method: M, input: Input<M>): Promise<Output<M>> => {
    called.add(method)
    const result = await core.call(method, input)
    expect(methods[method].output.parse(result), method).toEqual(result)
    return result
  }
  const checkEvents = () => {
    for (const e of seen) expect(events[e.name].parse(e.payload), e.name).toEqual(e.payload)
  }
  return { core, call, called, seen, checkEvents }
}

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    return (err as AppError).code
  }
  return "no error"
}

const diffOf = async (core: MockCore, prId: string, path: string) => (await core.call("files.diff", { prId, path })).diff

test("every method and event satisfies the contract", async () => {
  const { core, call, called, seen, checkEvents } = setup()
  await call("core.hello", {})
  await call("prs.list", {})
  const view = await call("prs.get", { prId: MAIN })
  await call("prs.refresh", { prId: MAIN })
  expect((await call("prs.find", { query: "audit" })).prs).toMatchObject([{ number: 229, state: "draft" }])
  const added = await call("prs.add", { url: "https://github.com/acme/site/pull/7" })
  await call("prs.get", { prId: added.prId })
  await call("prs.close", { prId: added.prId })
  expect((await call("prs.list", {})).prs.some((p) => p.id === added.prId)).toBe(false)
  await call("prs.add", { url: "https://github.com/acme/site/pull/7" })
  expect((await call("prs.list", {})).prs.some((p) => p.id === added.prId)).toBe(true)
  await call("prs.remove", { prId: added.prId })

  for (const file of view.files) {
    await call("files.diff", { prId: MAIN, path: file.path })
    await call("files.sessions", { prId: MAIN, path: file.path })
    await call("files.text", { prId: MAIN, path: file.path, headSha: "h" })
    await call("files.blame", { prId: MAIN, path: file.path, side: "new", headSha: "h" })
    await call("search.pr", { prId: MAIN, query: "review" })
  }
  await call("files.focus", { prId: MAIN, path: "src/chunks.ts", chunkIndex: 4, markReviewed: 3 })
  await call("files.setReviewed", { prId: MAIN, path: "src/detect.ts", reviewed: false })
  await call("briefs.get", { prId: MAIN })
  expect((await call("briefs.start", { prId: MAIN, force: true })).started).toBe(true)
  await core.idle()
  await call("briefs.chunk", { prId: MAIN, path: "src/chunks.ts", chunkIndex: 5 })
  await core.idle()

  await call("chat.send", { prId: MAIN, path: "src/detect.ts", text: "Why?" })
  await call("chat.send", { prId: MAIN, path: "src/detect.ts", text: "Skip to the next file", mayMove: true })
  await core.idle()
  await call("chat.list", { prId: MAIN, path: "src/detect.ts" })
  await call("chat.stop", { prId: MAIN })

  await call("verdicts.set", { prId: MAIN, path: "src/reviewer.ts", verdict: "changes", note: "Check the id first." })
  const line = { prId: MAIN, path: "src/reviewer.ts", side: "new" as const, line: 1, quote: "x" }
  const { comment } = await call("comments.save", { ...line, body: "Why?" })
  await call("comments.save", { ...line, id: comment.id, body: "Why this?" })
  expect((await call("comments.list", { prId: MAIN })).comments).toMatchObject([{ body: "Why this?" }])
  expect((await call("comments.imported", { prId: MAIN })).threads.length).toBeGreaterThan(0)
  await call("comments.judge", { prId: MAIN })
  expect((await call("comments.imported", { prId: MAIN })).threads.filter((t) => t.irrelevant).length).toBe(2)
  await call("comments.delete", { prId: MAIN, id: comment.id })
  const plan = await call("submit.plan", { prId: MAIN, summary: "One thing." })
  await call("submit.review", { prId: MAIN, event: "COMMENT", body: plan.body, expectedHeadSha: plan.headSha, planHash: plan.planHash })
  const { previewHash } = await call("submit.contextPreview", { prId: MAIN, note: "Hello" })
  await call("submit.context", { prId: MAIN, note: "Hello", expectedHeadSha: plan.headSha, previewHash })
  await call("submit.resolveContext", { prId: MAIN })

  const { repos } = await call("peers.list", {})
  await call("peers.import", { owner: repos[0]!.owner, repo: repos[0]!.repo })
  await call("peers.delete", { owner: repos[0]!.owner, repo: repos[0]!.repo })
  await call("data.usage", {})
  await call("data.clearCaches", {})
  await call("connections.list", {})
  const saved = await call("connections.save", {
    name: "Mine",
    kind: "openai-compatible",
    presetId: "custom",
    baseUrl: "https://llm.example.com/v1",
  })
  await core.setConnectionKey(saved.connection.id, "test-key")
  await call("connections.test", { id: saved.connection.id })
  await call("models.list", { refresh: true })
  await call("connections.delete", { id: saved.connection.id })
  await call("settings.get", {})
  await call("settings.update", { patch: { onboarded: true } })
  await call("agents.status", {})
  await call("agents.install", { agent: "claude-code" })
  await call("agents.uninstall", { agent: "opencode" })
  await call("agents.testCapture", {})
  await call("tools.status", { recheck: true })
  await core.idle()

  expect([...called].sort()).toEqual(Object.keys(methods).sort())
  expect([...new Set(seen.map((e) => e.name))].sort()).toEqual(Object.keys(events).sort())
  checkEvents()
})

describe.each(SCENARIOS)("scenario %s", (scenario) => {
  test("reads satisfy the contract and the data agrees with itself", async () => {
    const { core, call, checkEvents } = setup({ scenario })
    await core.idle()
    const { prs } = await call("prs.list", {})
    expect(prs.length === 0).toBe(["empty", "new", "checking"].includes(scenario))
    await call("connections.list", {})
    await call("models.list", {})
    await call("settings.get", {})
    await call("tools.status", {})
    await call("agents.status", {})
    for (const { id: prId, files, additions, deletions } of prs) {
      const view = await call("prs.get", { prId })
      expect(view.files).toHaveLength(files!)
      expect(view.files.reduce((n, f) => n + f.additions, 0)).toBe(additions)
      expect(view.files.reduce((n, f) => n + f.deletions, 0)).toBe(deletions)
      expect([...view.order].sort()).toEqual(view.files.map((f) => f.path).sort())
      await call("submit.plan", { prId })
      await call("submit.contextPreview", { prId })
      const { briefs } = await call("briefs.get", { prId })

      for (const row of view.files) {
        const d = await call("files.diff", { prId, path: row.path })
        await call("chat.list", { prId, path: row.path })
        const { sessions } = await call("files.sessions", { prId, path: row.path })
        expect(sessions).toHaveLength(row.sessionCount)
        expect(row.hasDiff).toBe(d.diff !== null)
        expect(countLines(d.diff ?? "")).toEqual({ additions: row.additions, deletions: row.deletions })
        expect(row.large).toBe(isLargeFile(row))
        expect(d.chunks.length > 0).toBe(row.large)
        if (row.pureRename) expect(row.status).toBe("renamed")
        if (d.diff === null) continue
        checkHunks(d.diff)

        const b = briefs.find((x) => x.path === row.path)
        if (!b || b.error) continue
        expect(b.diffHash).toBe(row.diffHash)
        const lines = d.diff.split("\n")
        for (const step of b.steps)
          for (const [from, to] of step.rows) {
            expect(from).toBeGreaterThanOrEqual(0)
            expect(to).toBeGreaterThanOrEqual(from)
            expect(to).toBeLessThan(lines.length)
          }
        if (b.steps.length) {
          const covered = new Set(b.steps.flatMap((s) => s.rows.flatMap(([a, z]) => Array.from({ length: z - a + 1 }, (_, i) => a + i))))
          const firstHunk = lines.findIndex((l) => l.startsWith("@@"))
          const uncovered = lines.flatMap((l, i) => (i > firstHunk && /^[+-]/.test(l) && !covered.has(i) ? [i] : []))
          expect(uncovered, row.path).toEqual([])
        }
        if (row.large) expect(b.chunkTitles).toHaveLength(d.chunks.length)
      }
    }
    checkEvents()
  })
})

/** Every hunk header's counts and new start must match its body. */
function checkHunks(diff: string) {
  const lines = diff.split("\n")
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/)
    if (!m) continue
    const [oldStart, olds, newStart, news] = m.slice(1).map(Number) as [number, number, number, number]
    const body: string[] = []
    for (let j = i + 1; j < lines.length && !lines[j]!.startsWith("@@"); j++) body.push(lines[j]!)
    expect(body.filter((l) => l[0] !== "+")).toHaveLength(olds)
    expect(body.filter((l) => l[0] !== "-")).toHaveLength(news)
    if (oldStart > 0) expect(newStart).toBe(oldStart + offset)
    offset += news - olds
  }
}

test("the default data tells the story in the designs", async () => {
  const { call } = setup()
  const view = await call("prs.get", { prId: MAIN })
  const row = (path: string) => view.files.find((f) => f.path === path)!
  expect(row("src/reviewer.ts")).toMatchObject({ additions: 84, deletions: 22, sessionCount: 2 })
  expect(row("src/chunks.ts")).toMatchObject({ large: true, progress: { current: 3, reviewed: [0, 1, 2], total: 8 } })
  expect(row("src/shared/paths.ts")).toMatchObject({ pureRename: true, previousPath: "src/paths.ts" })
  expect(row("docs/media/review.png")).toMatchObject({ hasDiff: false, lowTouch: true })
  expect(row("src/prereview.ts").verdictStale).toBe(true)
  expect(row("gui/state.ts").sessionCount).toBe(0)
  expect(view.order.slice(-3).every((p) => row(p).lowTouch)).toBe(true)
})

test("chunk briefs are cached and prefetch the next one only", async () => {
  const { core, call, seen } = setup()
  const first = await call("briefs.chunk", { prId: MAIN, path: "src/chunks.ts", chunkIndex: 0 })
  await core.idle()
  const again = await call("briefs.chunk", { prId: MAIN, path: "src/chunks.ts", chunkIndex: 0 })
  expect(again).toEqual(first)
  expect(
    seen.filter((e) => e.name === "brief.updated").map((e) => briefSchema.parse((e.payload as { brief: unknown }).brief).chunkIndex),
  ).toEqual([1])
  expect(await code(core.call("briefs.chunk", { prId: MAIN, path: "src/detect.ts", chunkIndex: 0 }))).toBe("invalid_input")
})

test("chat streams, queues and stops keeping the partial answer", async () => {
  const { core, call, seen } = setup()
  const path = "src/detect.ts"
  let deltas = 0
  core.on("chat.delta", () => void (++deltas === 3 && core.call("chat.stop", { prId: MAIN })))
  const first = await call("chat.send", { prId: MAIN, path, text: "First" })
  const second = await call("chat.send", { prId: MAIN, path, text: "Second" })
  expect([first.message.status, second.message.status]).toEqual(["done", "queued"])
  await core.idle()
  const { messages } = await call("chat.list", { prId: MAIN, path })
  expect(messages.map((m) => [m.role, m.status])).toEqual([
    ["user", "done"],
    ["user", "done"],
    ["assistant", "stopped"],
    ["assistant", "done"],
  ])
  const [stopped, done] = messages.filter((m) => m.role === "assistant")
  expect(stopped!.text.length).toBeGreaterThan(0)
  expect(stopped!.text.length).toBeLessThan(done!.text.length)
  const streamed = seen.filter((e) => e.name === "chat.delta" && (e.payload as { messageId: string }).messageId === done!.id)
  expect(streamed.map((e) => (e.payload as { delta: string }).delta).join("")).toBe(done!.text)
})

test("briefs running reports progress to the end", async () => {
  const { core, call, seen } = setup({ scenario: "running", latencyMs: 0, briefMs: 1 })
  expect(await call("briefs.get", { prId: MAIN })).toMatchObject({ status: "running", done: 4, total: 10 })
  await core.idle()
  expect(await call("briefs.get", { prId: MAIN })).toMatchObject({ status: "done", done: 10 })
  const progress = seen.filter((e) => e.name === "briefs.progress").map((e) => (e.payload as { done: number }).done)
  expect(progress.at(-1)).toBe(10)
})

test("verdicts go stale when a commit arrives, and publishing refuses the old head", async () => {
  const { core, call } = setup({ scenario: "self" })
  const plan = await call("submit.plan", { prId: MAIN })
  expect(plan).toMatchObject({ event: "CONTEXT", self: true, ready: true })
  core.pushCommit(MAIN, "src/reviewer.ts")
  expect(await code(core.call("submit.context", { prId: MAIN, expectedHeadSha: plan.headSha, previewHash: "old" }))).toBe("head_moved")
  expect(await call("submit.plan", { prId: MAIN })).toMatchObject({ ready: false, stale: ["src/reviewer.ts"] })
  await call("verdicts.set", { prId: MAIN, path: "src/reviewer.ts", verdict: "approved" })
  const next = await call("submit.plan", { prId: MAIN })
  const { previewHash } = await call("submit.contextPreview", { prId: MAIN })
  await call("submit.context", { prId: MAIN, expectedHeadSha: next.headSha, previewHash })
  expect((await call("submit.contextPreview", { prId: MAIN })).updatesExisting).toBe(true)
})

test("someone else's PR: imported context and a normal review", async () => {
  const { core, call } = setup({ scenario: "third-party" })
  const { prs } = await call("prs.list", {})
  expect(prs[0]!.id).toBe(WORKER)
  const view = await call("prs.get", { prId: WORKER })
  expect(view.viewer).toEqual({ login: "sam", isAuthor: false })
  expect(view.remoteContext).toMatchObject({ author: "dana", reusedBriefs: 3 })
  for (const f of view.files.filter((f) => !f.lowTouch)) await call("verdicts.set", { prId: WORKER, path: f.path, verdict: "approved" })
  const plan = await call("submit.plan", { prId: WORKER })
  expect(plan.event).toBe("APPROVE")
  await call("submit.review", { prId: WORKER, event: "APPROVE", body: plan.body, expectedHeadSha: plan.headSha, planHash: plan.planHash })
  expect(await diffOf(core, WORKER, "src/retry.ts")).toContain("JITTER")
})

test("failure scenarios throw the right codes", async () => {
  const noModel = createMockCore({ scenario: "no-model", latencyMs: 0 })
  expect((await noModel.call("settings.get", {})).settings.reviewerModel).toBeNull()
  expect(await code(noModel.call("briefs.start", { prId: MAIN }))).toBe("no_model")
  expect(await code(noModel.call("chat.send", { prId: MAIN, path: "src/detect.ts", text: "?" }))).toBe("no_model")

  const offline = createMockCore({ scenario: "offline", latencyMs: 0 })
  expect(await offline.call("prs.get", { prId: MAIN })).toMatchObject({ stale: true, error: { code: "offline" } })
  expect(await code(offline.call("prs.add", { url: "https://github.com/a/b/pull/1" }))).toBe("offline")

  const signedOut = createMockCore({ scenario: "error", latencyMs: 0 })
  expect((await signedOut.call("tools.status", {})).ghLogin).toBeNull()
  expect((await signedOut.call("prs.get", { prId: MAIN })).error?.code).toBe("gh_unauthenticated")
  expect((await signedOut.call("briefs.get", { prId: MAIN })).briefs.some((b) => b.error)).toBe(true)
  await signedOut.call("chat.send", { prId: MAIN, path: "src/detect.ts", text: "?" })
  await signedOut.idle()
  expect((await signedOut.call("chat.list", { prId: MAIN, path: "src/detect.ts" })).messages.at(-1)).toMatchObject({ status: "error" })

  const missing = createMockCore({ search: "?mock=error&gh=missing&latency=0" })
  expect((await missing.call("prs.get", { prId: MAIN })).error?.code).toBe("tool_missing")

  const core = createMockCore({ latencyMs: 0 })
  expect(await code(core.call("prs.get", { prId: "nope" }))).toBe("not_found")
  expect(await code(core.call("prs.add", { url: "not a url" }))).toBe("invalid_url")
  expect(await code(core.call("chat.send", { prId: MAIN, path: "src/detect.ts", text: "" }))).toBe("invalid_input")
  expect(await code(core.call("settings.update", { patch: { prereview: { concurrency: 99 } } }))).toBe("invalid_input")
})

test("a saved key is never readable, and is dropped when the address changes", async () => {
  const { core, call, seen } = setup()
  const base = { name: "Mine", kind: "openai-compatible" as const, presetId: "custom", baseUrl: "https://llm.example.com/v1" }
  const { connection } = await call("connections.save", base)
  await core.setConnectionKey(connection.id, "EXAMPLE-KEY-VALUE")
  const outputs = [await call("connections.list", {}), await call("models.list", {}), await call("settings.get", {}), seen]
  expect(JSON.stringify(outputs)).not.toContain("EXAMPLE-KEY-VALUE")
  expect((outputs[0] as Output<"connections.list">).connections.find((c) => c.id === connection.id)?.hasKey).toBe(true)
  const moved = await call("connections.save", { ...base, id: connection.id, baseUrl: "https://other.example.com/v1" })
  expect(moved.connection.hasKey).toBe(false)
})

test("briefs that fail end the job in error", async () => {
  const { core, call } = setup({ scenario: "error" })
  await call("briefs.start", { prId: MAIN, force: true })
  await core.idle()
  const state = await call("briefs.get", { prId: MAIN })
  expect(state.status).toBe("error")
  expect(state.briefs.filter((b) => b.error)).toHaveLength(1)
})

test("the clock is deterministic and answers are copies", async () => {
  const a = createMockCore({ latencyMs: 0 })
  const b = createMockCore({ latencyMs: 0 })
  expect(await a.call("prs.get", { prId: MAIN })).toEqual(await b.call("prs.get", { prId: MAIN }))
  const { settings } = await a.call("settings.get", {})
  settings.onboarded = false
  expect((await a.call("settings.get", {})).settings.onboarded).toBe(true)
})

test("publishing sends only what was shown, never twice in a row, and resolving posts nothing", async () => {
  const { core, call } = setup({ scenario: "third-party" })
  for (const f of (await call("prs.get", { prId: WORKER })).files.filter((f) => !f.lowTouch))
    await call("verdicts.set", { prId: WORKER, path: f.path, verdict: "approved" })
  const send = async () => {
    const plan = await call("submit.plan", { prId: WORKER })
    return core.call("submit.review", {
      prId: WORKER,
      event: plan.event as "APPROVE" | "REQUEST_CHANGES",
      body: plan.body,
      expectedHeadSha: plan.headSha,
      planHash: plan.planHash,
    })
  }
  const shown = await call("submit.plan", { prId: WORKER })
  const path = shown.approved[0]!
  await call("verdicts.set", { prId: WORKER, path, verdict: "changes", note: "wait" })
  expect(
    await code(
      core.call("submit.review", {
        prId: WORKER,
        event: "APPROVE",
        body: shown.body,
        expectedHeadSha: shown.headSha,
        planHash: shown.planHash,
      }),
    ),
  ).toBe("conflict")
  await call("verdicts.set", { prId: WORKER, path, verdict: "approved" })
  await send()
  await call("verdicts.set", { prId: WORKER, path, verdict: "changes", note: "wait" })
  await send()
  await call("verdicts.set", { prId: WORKER, path, verdict: "approved" })
  await send()
  expect(await code(send())).toBe("conflict")
  expect(await code(core.call("submit.resolveContext", { prId: WORKER }))).toBe("not_found")
})

test("the reviewed flag lapses with its diff, and only changes are announced", async () => {
  const { core, call } = setup({ scenario: "self" })
  let updates = 0
  core.on("pr.updated", () => void updates++)
  const path = "src/reviewer.ts"
  const reviewed = async () => (await call("prs.get", { prId: MAIN })).files.find((f) => f.path === path)!.reviewed
  await call("files.setReviewed", { prId: MAIN, path, reviewed: true })
  updates = 0
  await call("files.setReviewed", { prId: MAIN, path, reviewed: true })
  await call("files.focus", { prId: MAIN, path })
  expect(updates).toBe(0)
  await call("verdicts.set", { prId: MAIN, path, verdict: "changes", note: "no" })
  await call("verdicts.set", { prId: MAIN, path, verdict: "changes", note: "no" })
  expect(updates).toBe(1)
  core.pushCommit(MAIN, path)
  expect(await reviewed()).toBe(false)
})
