import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import path from "node:path"
import { AppError, methods } from "@meatfirewall/shared"
import { CoreEventBus } from "../../src/server/events.ts"
import type { Dispatch } from "../../src/server/dispatch.ts"
import { RpcError } from "../../src/server/dispatch.ts"
import { serve, type ServeOptions } from "../../src/server/transport.ts"
import { deferred, setup } from "./fakes.ts"

class Output extends EventEmitter {
  writes: string[] = []
  full = false
  write(chunk: string) {
    this.writes.push(chunk)
    return !this.full
  }
  messages() {
    for (const w of this.writes) expect(w.indexOf("\n")).toBe(w.length - 1)
    return this.writes.map((w) => JSON.parse(w))
  }
}

function channel() {
  const queue: (Uint8Array | string)[] = []
  let wake = deferred()
  let ended = false
  async function* input() {
    for (;;) {
      while (queue.length) yield queue.shift()!
      if (ended) return
      await wake.promise
      wake = deferred()
    }
  }
  return {
    input: input(),
    push: (c: Uint8Array | string) => (queue.push(c), wake.resolve()),
    end: () => ((ended = true), wake.resolve()),
  }
}

const logs: string[] = []
const logger = {
  info: (m: string) => void logs.push(m),
  warn: (m: string) => void logs.push(m),
  error: (m: string, d?: object) => void logs.push(`${m} ${JSON.stringify(d)}`),
}
const req = (id: number, method: string, params: unknown = {}) => `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`

function start(dispatch: Dispatch, extra: Partial<ServeOptions> = {}) {
  const io = channel()
  const output = new Output()
  const server = serve({ input: io.input, output, dispatch, logger, ...extra })
  return { ...io, output, server }
}

describe("transport", () => {
  test("handles split UTF-8, several lines in a chunk, CRLF and a very large line", async () => {
    const s = start(async (_, params) => params)
    const bytes = Buffer.from(req(1, "echo", { t: "é🥩" }))
    for (const b of bytes) s.push(new Uint8Array([b]))
    const huge = "x".repeat(5_000_000)
    const rest = Buffer.from(`${req(2, "echo").trim()}\r\n\n${req(3, "echo", { huge })}`)
    for (let i = 0; i < rest.length; i += 65_536) s.push(rest.subarray(i, i + 65_536))
    s.push(req(4, "echo").trim()) // no trailing newline
    s.end()
    await s.server.done
    const out = s.output.messages()
    expect(out.map((m) => m.id).sort()).toEqual([1, 2, 3, 4])
    expect(out.find((m) => m.id === 1).result).toEqual({ t: "é🥩" })
    expect(out.find((m) => m.id === 3).result.huge).toHaveLength(huge.length)
  })

  test("bad input gets an error and the next request still works", async () => {
    const s = start(async () => ({}), { maxLineBytes: 100 })
    s.push("{nope\n")
    s.push("[1]\nnull\n")
    s.push("y".repeat(80))
    s.push("y".repeat(80))
    s.push("y".repeat(80) + "\n")
    s.push("z".repeat(200) + "\n")
    s.push(req(9, "ok"))
    s.end()
    await s.server.done
    const out = s.output.messages()
    expect(out.map((m) => m.error?.code ?? m.id)).toEqual([-32700, -32600, -32600, -32700, -32700, 9])
    expect(out[0]).toMatchObject({ id: null, error: { data: { code: "invalid_input" } } })
  })

  test("requests run concurrently; notifications get no reply", async () => {
    const gate = deferred()
    const s = start(async (method) => (method === "slow" ? gate.promise.then(() => "slow") : "fast"))
    s.push(req(1, "slow") + req(2, "fast") + '{"jsonrpc":"2.0","method":"fast"}\n')
    await Bun.sleep(5)
    expect(s.output.messages().map((m) => m.id)).toEqual([2])
    gate.resolve()
    s.end()
    await s.server.done
    expect(s.output.messages().map((m) => m.id)).toEqual([2, 1])
  })

  test("waits for drain, keeps order, and stops reading while backed up", async () => {
    let handled = 0
    const s = start(async () => (handled++, "r".repeat(100)), { highWaterChars: 10 })
    s.output.full = true
    s.push(req(1, "a") + req(2, "a"))
    await Bun.sleep(5)
    s.push(req(3, "a"))
    await Bun.sleep(5)
    expect(s.output.writes).toHaveLength(1)
    expect(handled).toBe(2)
    s.output.full = false
    s.output.emit("drain")
    s.end()
    await s.server.done
    expect(s.output.messages().map((m) => m.id)).toEqual([1, 2, 3])
  })

  test("a closed pipe does not hang or crash", async () => {
    const s = start(async () => 1)
    s.output.full = true
    s.push(req(1, "a"))
    await Bun.sleep(5)
    s.output.emit("error", new Error("EPIPE"))
    s.push(req(2, "a"))
    s.end()
    await s.server.done
    expect(s.output.writes).toHaveLength(1)
  })

  test("finishes on end of input even if the client stops reading", async () => {
    const s = start(async () => 1, { drainTimeoutMs: 10 })
    s.output.full = true
    s.push(req(1, "a") + req(2, "a"))
    s.end()
    await s.server.done
    expect(s.output.writes).toHaveLength(1)
  })

  test("close() stops reading but answers what is running; slow requests time out", async () => {
    const s = start(async (m) => (m === "never" ? new Promise(() => {}) : 1), { requestTimeoutMs: 10, drainTimeoutMs: 500 })
    s.push(req(1, "never"))
    await Bun.sleep(1)
    s.server.close()
    await s.server.done
    expect(s.output.messages()[0]).toMatchObject({ id: 1, error: { data: { code: "timeout" } } })
  })

  test("errors carry data.code and never internals", async () => {
    logs.length = 0
    const s = start(async (m) => {
      if (m === "app") throw new AppError("head_moved", "The PR changed")
      if (m === "rpc") throw new RpcError(-32601, "not_found", "Unknown method")
      throw new TypeError("const apiKey = 'sk-abcdefgh12345' at /Users/x/code.ts")
    })
    s.push(req(1, "app") + req(2, "rpc") + req(3, "boom"))
    s.end()
    await s.server.done
    const [a, b, c] = s.output.messages()
    expect(a.error).toEqual({ code: -32000, message: "The PR changed", data: { code: "head_moved" } })
    expect(b.error.code).toBe(-32601)
    expect(c.error).toMatchObject({ code: -32000, data: { code: "internal" } })
    expect(JSON.stringify([c, logs])).not.toMatch(/apiKey|code\.ts/)
  })

  test("events are notifications named after the event", async () => {
    const events = new CoreEventBus(logger, 1000)
    const s = start(async () => 1, { events })
    events.emit("chat.delta", { prId: "p", path: "a", messageId: "m", delta: "hi" })
    s.end()
    await s.server.done
    expect(s.output.messages()).toEqual([
      { jsonrpc: "2.0", method: "chat.delta", params: { prId: "p", path: "a", messageId: "m", delta: "hi" } },
    ])
  })
})

describe("events", () => {
  const delta = (messageId: string, d: string) => ({ prId: "p", path: "a", messageId, delta: d })
  const message = { id: "m1", prId: "p", path: "a", role: "assistant" as const, text: "abc", status: "done" as const, createdAt: 1 }

  test("coalesces deltas and flushes them before anything else", async () => {
    const bus = new CoreEventBus(logger, 5)
    const seen: string[] = []
    bus.subscribe(() => {
      throw new Error("bad listener")
    })
    bus.subscribe((e, p: any) => seen.push(`${e}:${p.delta ?? p.message?.id}`))
    for (const c of "abc") bus.emit("chat.delta", delta("m1", c))
    bus.emit("chat.delta", delta("m2", "z"))
    bus.emit("chat.updated", { prId: "p", message })
    expect(seen).toEqual(["chat.delta:abc", "chat.delta:z", "chat.updated:m1"])
    bus.emit("chat.delta", delta("m1", "d"))
    await Bun.sleep(20)
    expect(seen.at(-1)).toBe("chat.delta:d")
  })

  test("drops invalid payloads and strips unknown fields", () => {
    const bus = new CoreEventBus(logger)
    const seen: unknown[] = []
    bus.subscribe((_, p) => seen.push(p))
    bus.emit("pr.updated", {} as never)
    bus.emit("nonsense" as never, {} as never)
    bus.emit("pr.updated", { prId: "p", secret: "s" } as never)
    expect(seen).toEqual([{ prId: "p" }])
  })
})

describe("dispatch", () => {
  test("validates input and output, separates host methods", async () => {
    const t = setup()
    for (const method of ["nope", "toString", "__proto__"]) await expect(t.call(method)).rejects.toMatchObject({ rpcCode: -32601 })
    await expect(t.call("prs.get", { prId: 5 })).rejects.toMatchObject({ rpcCode: -32602, code: "invalid_input" })
    expect(await t.call("core.hello", undefined)).toEqual({ version: "9.9.9", home: process.env.MEATFIREWALL_HOME! })
    expect(await t.call("host.shutdown")).toEqual({ ok: true })
    await Bun.sleep(1)
    expect(t.shutdowns()).toBe(1)
    // The fake publish service returns nothing, which is not a valid plan.
    await expect(t.call("submit.plan", { prId: "p" })).rejects.toMatchObject({ code: "internal" })
  })

  test("routes the service methods", async () => {
    const t = setup()
    expect((await t.call("briefs.get", { prId: "p" })).status).toBe("idle")
    expect(await t.call("chat.stop", { prId: "p" })).toEqual({ ok: true })
    expect(await t.call("chat.list", { prId: "p", path: "a" })).toEqual({ messages: [] })
    expect((await t.call("agents.status")).agents).toHaveLength(1)
    expect((await t.call("agents.install", { agent: "opencode" })).status.installed).toBe("yes")
    expect(await t.call("agents.testCapture")).toEqual({ received: true })
    expect(await t.call("submit.review", { prId: "p", event: "APPROVE", body: "", expectedHeadSha: "h", planHash: "x" })).toEqual({
      ok: true,
    })
    expect(t.serviceCalls.map((c) => c.split(" ")[0])).toEqual([
      "getBriefs",
      "stop",
      "listMessages",
      "status",
      "install",
      "testCapture",
      "submitReview",
    ])
    expect(Object.keys(t.handlers).sort()).toEqual(Object.keys(methods).sort())
  })
})

test("in a real process, stdout carries only protocol, under a slow reader", async () => {
  const script = path.join(process.env.MEATFIREWALL_HOME!, "serve.ts")
  const server = path.resolve(import.meta.dir, "../../src/server")
  await Bun.write(
    script,
    `import { claimStdout, createStderrLogger } from ${JSON.stringify(`${server}/logging.ts`)}
import { serve } from ${JSON.stringify(`${server}/transport.ts`)}
const output = claimStdout()
const big = "é".repeat(1_000_000)
const s = serve({ input: process.stdin, output, logger: createStderrLogger(), dispatch: async () => {
  console.log("noise-log"); console.info("noise-info"); process.stdout.write("noise-write\\n")
  return big
} })
await s.done
process.exit(0)`,
  )
  const child = Bun.spawn([process.execPath, script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  void child.stdin.write([1, 2, 3, 4, 5].map((i) => req(i, "x")).join(""))
  void child.stdin.end()
  const errText = new Response(child.stderr).text()
  await Bun.sleep(200)
  const lines = (await new Response(child.stdout).text()).trim().split("\n")
  expect(lines.map((l) => JSON.parse(l).id).sort()).toEqual([1, 2, 3, 4, 5])
  expect(JSON.parse(lines[0]!).result).toHaveLength(1_000_000)
  expect(await errText).toContain("noise-log")
  expect(await errText).toContain("noise-info")
  expect(await errText).toContain("noise-write")
  expect(await child.exited).toBe(0)
})
