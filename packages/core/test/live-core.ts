/**
 * Runs the real core process against a public PR (read-only) and a fake local LLM host.
 * Not part of `bun test`: it needs the network and a signed-in gh.
 *
 *   bun packages/core/test/live-core.ts [https://github.com/owner/repo/pull/N]
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const url = process.argv[2] ?? "https://github.com/cli/cli/pull/9000"
const home = mkdtempSync(join(tmpdir(), "mf-live-"))
let calls = 0
const KEY = "test-key-live-core"
const llm = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "fake-1", object: "model" }] })
    if (req.headers.get("authorization") !== `Bearer ${KEY}`) return new Response("{}", { status: 401 })
    calls++
    const body = JSON.stringify(await req.json())
    const text = body.includes("severity")
      ? JSON.stringify({
          severity: 3,
          title: "A change",
          what: "It changes code.",
          why: "The person asked.",
          intent: "matches",
          concerns: [],
          sessions: [],
          steps: [],
          chunkTitles: [],
        })
      : "This is the answer."
    const events = [...text.match(/.{1,40}/gs)!].map((content) => ({ choices: [{ index: 0, delta: { content } }] }))
    const lines = [
      ...events,
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`)
    return new Response([...lines, "data: [DONE]\n\n"].join(""), { headers: { "content-type": "text/event-stream" } })
  },
})
const command = process.env.CORE_BIN ? [process.env.CORE_BIN] : [process.execPath, join(import.meta.dir, "../src/main.ts")]
const core = Bun.spawn(command, { env: { ...process.env, MEATFIREWALL_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
const log = new Response(core.stderr).text()
const waiting = new Map<number, { resolve(v: any): void; reject(e: unknown): void }>()
const events: { method: string; params: any }[] = []
void (async () => {
  let rest = ""
  for await (const part of core.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + part).split("\n")
    rest = lines.pop()!
    for (const line of lines) {
      const m = JSON.parse(line)
      if (m.id === undefined) events.push(m)
      else if (m.error) waiting.get(m.id)!.reject(new Error(`${m.error.data?.code}: ${m.error.message}`))
      else waiting.get(m.id)!.resolve(m.result)
    }
  }
})()
let id = 0
const call = (method: string, params: unknown = {}): Promise<any> => {
  const n = ++id
  void core.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`)
  return new Promise((resolve, reject) => waiting.set(n, { resolve, reject }))
}
const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 300; i++) {
    if (ok()) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out: ${what}`)
}
const step = async <T>(name: string, run: () => Promise<T>, show: (v: T) => unknown = () => ""): Promise<T> => {
  const t = performance.now()
  const v = await run()
  console.log(`ok   ${name} (${Math.round(performance.now() - t)} ms)`, show(v))
  return v
}

let failed = false
try {
  await step(
    "core.hello",
    () => call("core.hello"),
    (v) => v.version,
  )
  await step(
    "tools.status",
    () => call("tools.status"),
    (v) => v.tools.map((t: any) => `${t.name}:${t.ok}`).join(" "),
  )
  const { prId } = await step("prs.add", () => call("prs.add", { url }))
  const view = await step(
    "prs.get",
    () => call("prs.get", { prId }),
    (v) => ({ files: v.files.length, stale: v.stale, error: v.error }),
  )
  const target = view.files.find((f: any) => !f.lowTouch) ?? view.files[0]
  const path = target.path
  const file = await step(
    "files.diff",
    () => call("files.diff", { prId, path }),
    (v) => `${v.diff?.length} characters`,
  )
  if (file.diffHash !== target.diffHash) throw new Error("prs.get and files.diff disagree on the hash")
  await call("briefs.start", { prId }).then(
    () => {
      throw new Error("briefs started without a model")
    },
    (e) => console.log("ok   no model yet:", e.message),
  )
  const { connection } = await call("connections.save", {
    name: "Fake",
    kind: "openai-compatible",
    presetId: "custom",
    baseUrl: `http://127.0.0.1:${llm.port}/v1`,
  })
  await call("host.setSecret", { connectionId: connection.id, secret: KEY })
  await step(
    "connections.test",
    () => call("connections.test", { id: connection.id, modelId: "fake-1" }),
    (v) => v,
  )
  await step(
    "models.list",
    () => call("models.list", { refresh: true }),
    (v) => v.models.map((m: any) => m.id),
  )
  await call("settings.update", { patch: { reviewerModel: { connectionId: connection.id, modelId: "fake-1" } } })
  await step(
    "briefs",
    async () => {
      events.length = 0
      await call("briefs.start", { prId })
      await until("briefs", () => events.some((e) => e.method === "briefs.progress" && ["done", "error"].includes(e.params.status)))
      return call("briefs.get", { prId })
    },
    (v) => ({
      status: v.status,
      briefs: v.briefs.length,
      errors: v.briefs.filter((b: any) => b.error).length,
      steps: v.briefs.find((b: any) => b.path === path)?.steps.length,
    }),
  )
  await step(
    "chat",
    async () => {
      await call("chat.send", { prId, path, text: "What is this?" })
      await until("answer", () =>
        events.some(
          (e) =>
            e.method === "chat.updated" && e.params.message.role === "assistant" && ["done", "error"].includes(e.params.message.status),
        ),
      )
      return call("chat.list", { prId, path })
    },
    (v) => v.messages.map((m: any) => `${m.role}:${m.status}:${m.error ?? m.text}`),
  )
  await step(
    "verdicts.set",
    () => call("verdicts.set", { prId, path, verdict: "changes", note: "Look here", diffHash: file.diffHash }),
    (v) => v.verdict.verdict,
  )
  await step(
    "submit.plan",
    () => call("submit.plan", { prId }),
    (v) => ({ event: v.event, self: v.self, ready: v.ready, decided: v.decided, total: v.total }),
  )
  console.log(`LLM calls: ${calls}`)
  await step(
    "agents.testCapture",
    () => call("agents.testCapture"),
    (v) => v.received,
  )
  await step(
    "agents.status",
    () => call("agents.status"),
    (v) => {
      const outside = v.agents.filter((a: any) => a.configPath && !a.configPath.startsWith(home))
      if (outside.length) throw new Error(`capture looks outside the test home: ${outside[0].configPath}`)
      return v.agents.map((a: any) => `${a.agent}:${a.installed}`).join(" ")
    },
  )
  void core.stdin.end()
  await step(
    "exits when stdin closes",
    () => core.exited,
    (c) => `code ${c}`,
  )
} catch (err) {
  failed = true
  console.error("FAILED", err)
  core.kill()
}
const text = await log
console.log(`--- core log (${text.length} characters)${text.includes(KEY) ? " CONTAINS THE KEY" : ""}\n${text.slice(0, 3000)}`)
void llm.stop(true)
rmSync(home, { recursive: true, force: true })
process.exit(failed || text.includes(KEY) ? 1 : 0)
