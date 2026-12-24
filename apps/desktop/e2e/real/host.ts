/**
 * Stands in for the Rust shell: starts the real core in a temporary home and answers the webview's
 * Tauri commands from it, so the window runs on its production bridge. Also a fake LLM host.
 */
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import type { Page } from "@playwright/test"

export const KEY = "test-key-real-core"
const main = fileURLToPath(new URL("../../../../packages/core/src/main.ts", import.meta.url))

async function startLlm() {
  const prompts: string[] = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const part of req) body += part
    if (req.headers.authorization !== `Bearer ${KEY}`)
      return void res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"bad key"}}')
    if (req.url!.endsWith("/models"))
      return void res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ object: "list", data: [{ id: "fake-1", object: "model" }] }))
    prompts.push(body)
    const brief = {
      severity: 3,
      title: "A change",
      what: "It changes code.",
      why: "The person asked.",
      intent: "matches",
      concerns: [],
      sessions: [],
      steps: [],
      chunkTitles: [],
    }
    const text = body.includes("severity") ? JSON.stringify(brief) : "This is the answer from the model."
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`)
    for (const content of text.match(/.{1,12}/gs)!) {
      send({ choices: [{ index: 0, delta: { content } }] })
      await new Promise((r) => setTimeout(r, 5))
    }
    send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    res.end("data: [DONE]\n\n")
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, prompts, stop: () => server.close() }
}

export async function startHost() {
  const llm = await startLlm()
  const home = mkdtempSync(join(tmpdir(), "mf-real-"))
  const core = spawn("bun", [main], { env: { ...process.env, MEATFIREWALL_HOME: home }, stdio: ["pipe", "pipe", "pipe"] })
  let log = ""
  core.stderr.on("data", (d) => (log += d))
  const waiting = new Map<number, (v: { result?: unknown; error?: unknown }) => void>()
  const calls: { method: string; params: any }[] = []
  const events: { method: string; params: any }[] = []
  let onEvent: (e: unknown) => void = () => {}
  createInterface({ input: core.stdout }).on("line", (line) => {
    const m = JSON.parse(line)
    if (m.id !== undefined) return waiting.get(m.id)?.(m)
    events.push(m)
    onEvent({ method: m.method, params: m.params })
  })
  let id = 0
  const send = (method: string, params: unknown = {}) => {
    calls.push({ method, params })
    const n = ++id
    core.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`)
    return new Promise<{ result?: any; error?: any }>((r) => waiting.set(n, r))
  }
  const hello = (await send("core.hello")).result
  const status = { state: "running", version: hello.version, home: hello.home, restarts: 0, error: null }
  const keychain = new Map<string, string>()

  async function command(cmd: string, args: any): Promise<{ result?: unknown; error?: unknown }> {
    if (cmd === "core_call") return send(args.method, args.params)
    if (cmd === "core_status") return { result: status }
    if (cmd === "set_connection_key") {
      if (args.key === null || args.key === undefined) keychain.delete(args.connectionId)
      else keychain.set(args.connectionId, args.key)
      const { error } = await send("host.setSecret", { connectionId: args.connectionId, secret: args.key ?? null })
      return error ? { error } : { result: null }
    }
    return { error: { code: "internal", message: `No such command: ${cmd}` } }
  }

  /** Call before page.goto. */
  async function attach(page: Page) {
    await page.exposeFunction("__host", command)
    let queue = Promise.resolve()
    onEvent = (payload) => {
      queue = queue.then(() => page.evaluate((p) => (window as any).__emit?.("core://event", p), payload)).catch(() => {})
    }
    await page.addInitScript(() => {
      const w = window as any
      const callbacks = new Map<number, (v: unknown) => void>()
      const heard: { event: string; handler: number }[] = []
      let next = 0
      w.__emit = (event: string, payload: unknown) => {
        for (const l of heard) if (l.event === event) callbacks.get(l.handler)?.({ event, id: l.handler, payload })
      }
      w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_: string, id: number) => callbacks.delete(id) }
      w.__TAURI_INTERNALS__ = {
        transformCallback(cb: (v: unknown) => void) {
          callbacks.set(++next, cb)
          return next
        },
        unregisterCallback: (id: number) => callbacks.delete(id),
        async invoke(cmd: string, args: any) {
          if (cmd === "plugin:event|listen") {
            heard.push({ event: args.event, handler: args.handler })
            return args.handler
          }
          if (cmd.startsWith("plugin:")) return null
          const { result, error } = await w.__host(cmd, args)
          if (error) throw error
          return result
        },
      }
    })
  }

  return {
    llm,
    home,
    calls,
    events,
    keychain,
    attach,
    log: () => log,
    async call(method: string, params: unknown = {}): Promise<any> {
      const { result, error } = await send(method, params)
      if (error) throw new Error(`${method}: ${error.message}`)
      return result
    },
    async stop() {
      core.stdin.end()
      await new Promise((r) => core.once("exit", r))
      llm.stop()
      rmSync(home, { recursive: true, force: true })
    },
  }
}
