/** Review findings 18 and 24: the core answers at once, and quits well within the host's limit. */
import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { AppError } from "@meatfirewall/shared"
import { startCapture } from "../../src/capture/service.ts"
import { CoreEventBus } from "../../src/server/events.ts"
import { serve } from "../../src/server/transport.ts"
import { cleanup, harness, listInbox, sandbox } from "../capture/helpers.ts"
import type { ToolRunner } from "../../src/ports.ts"

cleanup()

/** A `gh` that answers only when it is aborted. */
function stuckGh() {
  const seen = { runs: 0, aborted: 0 }
  const tools: ToolRunner = {
    resolve: async () => "/gh",
    reset() {},
    run: (_t, _a, opts) =>
      new Promise((_, reject) => {
        seen.runs++
        opts?.signal?.addEventListener("abort", () => (seen.aborted++, reject(new AppError("aborted", "Stopped"))), { once: true })
      }),
  }
  return { tools, seen }
}

describe("18: a full inbox and a slow GitHub do not hold up the start", () => {
  const event = (cwd: string, i: number) => ({
    mf: 1,
    agent: "antigravity",
    at: Date.now() - 2 * 24 * 3600_000,
    cwd,
    branch: `b${i}`,
    head: "",
    payload: {
      hookEventName: "PostToolUse",
      conversationId: `c${i}`,
      toolCall: { name: "run_command", args: { CommandLine: "gh pr create --fill" } },
      stepIdx: 3,
    },
  })

  test("startCapture returns at once, and stop cancels the lookup without losing the event", async () => {
    const box = sandbox()
    const gh = stuckGh()
    const h = harness(box, { tools: gh.tools })
    mkdirSync(h.inbox, { recursive: true })
    for (let i = 0; i < 3; i++) writeFileSync(path.join(h.inbox, `p.antigravity.${i}.json`), JSON.stringify(event(box.root, i)))
    const started = await Promise.race([startCapture(h.deps), Bun.sleep(1000).then(() => undefined)])
    expect(started).toBeDefined()
    for (let i = 0; i < 200 && !gh.seen.runs; i++) await Bun.sleep(5)
    const stopped = await Promise.race([started!.stop().then(() => true), Bun.sleep(1000).then(() => false)])
    expect(stopped).toBe(true)
    expect(gh.seen).toEqual({ runs: 1, aborted: 1 })
    // Cancelled, not given up on: every event is still there for next time.
    expect(listInbox(h).filter((n) => n.endsWith(".json"))).toHaveLength(3)
  })
})

describe("24: closing does not wait out requests that will not finish", () => {
  const start = (dispatch: (m: string) => Promise<unknown>) => {
    const sent: any[] = []
    let push!: (line: string) => void
    let end!: () => void
    const input = (async function* () {
      const queue: string[] = []
      let wake = () => {}
      let over = false
      push = (l) => (queue.push(l), wake())
      end = () => ((over = true), wake())
      for (;;) {
        if (queue.length) yield queue.shift()!
        else if (over) return
        else await new Promise<void>((r) => (wake = r))
      }
    })()
    const output = { write: (c: string) => (sent.push(JSON.parse(c)), true), once() {}, off() {} }
    const server = serve({
      input,
      output,
      dispatch: (m) => dispatch(m),
      logger: { info() {}, warn() {}, error() {} },
      events: new CoreEventBus(),
    })
    const call = (id: number, method: string) => push(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`)
    return { server, call, end: () => end(), sent }
  }

  test("an ordinary request is given up on well inside the host's 3 s", async () => {
    const s = start(() => new Promise(() => {}))
    await Bun.sleep(5)
    s.call(1, "prs.get")
    await Bun.sleep(5)
    const from = performance.now()
    s.end()
    await s.server.done
    expect(performance.now() - from).toBeLessThan(2000)
  })

  test("a publish in flight is waited for, and its answer goes out", async () => {
    const s = start(async () => (await Bun.sleep(1600), { ok: true }))
    await Bun.sleep(5)
    s.call(1, "submit.review")
    await Bun.sleep(5)
    s.end()
    await s.server.done
    expect(s.sent).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }])
  }, 10_000)
})
