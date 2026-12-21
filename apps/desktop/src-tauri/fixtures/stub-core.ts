/**
 * Stand-in for packages/core: speaks the same newline-delimited JSON-RPC over stdio.
 * The test.* methods exist only so the Rust supervisor can be exercised.
 */
import { homedir } from "node:os"
import { join } from "node:path"

type Request = { id: number; method: string; params: any }

const secrets = new Set<string>()
let publishing = 0
const received: { id: string; replay: boolean }[] = []
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
const fail = (id: number, code: string, message: string, details?: object) =>
  send({ id, error: { code: -32000, message, data: { code, details } } })

async function handle({ id, method, params }: Request) {
  const reply = (result: unknown) => send({ id, result })
  if (method.startsWith("submit.")) publishing++
  switch (method) {
    case "core.hello":
      return reply({ version: "0.0.0-stub", home: process.env.MEATFIREWALL_HOME ?? join(homedir(), ".local/share/meatfirewall") })
    case "host.setSecret":
      received.push({ id: params.connectionId, replay: params.replay === true })
      // Stands for a connection that was deleted, or moved to another address.
      if (params.replay && params.connectionId.startsWith("gone-")) return reply({ ok: true, refused: true })
      if (params.secret !== null && params.connectionId.startsWith("bad-")) return fail(id, "invalid_input", "That key has characters an address cannot carry")
      params.secret === null ? secrets.delete(params.connectionId) : secrets.add(params.connectionId)
      return reply({ ok: true })
    case "host.shutdown":
      process.stderr.write("stub: host.shutdown received\n")
      reply({ ok: true })
      // Like the core, a publish in flight is finished first.
      while (publishing) await Bun.sleep(10)
      return setImmediate(() => process.exit(0))
    case "test.echo":
      return reply(params)
    case "test.secrets": // ids only, never values
      return reply([...secrets].sort())
    case "test.received":
      return reply(received)
    case "submit.review":
    case "briefs.chunk":
      await Bun.sleep(params.ms)
      reply({ ok: true })
      if (method.startsWith("submit.")) publishing--
      return
    case "test.notify":
      send({ method: "toast", params })
      return reply({ ok: true })
    case "test.error":
      return fail(id, "head_moved", "The head moved", { headSha: "abc" })
    case "test.split": {
      // One reply in two writes, preceded by junk that is not protocol.
      const line = JSON.stringify({ jsonrpc: "2.0", id, result: { text: "héllo ✓".repeat(20000) } }) + "\n"
      process.stdout.write("not json\n" + line.slice(0, 7))
      await Bun.sleep(20)
      return process.stdout.write(line.slice(7))
    }
    case "test.log":
      process.stderr.write(params.line + "\n")
      return reply({ ok: true })
    case "test.crash":
      return process.exit(1)
    case "test.hang":
      return
    case "spike.report": // Spike S2: typed test text, never real data.
      process.stderr.write(`S2 ${JSON.stringify(params)}\n`)
      return reply({ ok: true })
    default:
      return fail(id, "not_found", `Unknown method ${method}`)
  }
}

let buffer = ""
const decoder = new TextDecoder()
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  const lines = buffer.split("\n")
  buffer = lines.pop()!
  for (const line of lines) if (line.trim()) void handle(JSON.parse(line))
}
while (publishing) await Bun.sleep(10)
process.exit(0) // stdin closed: the app is gone, so never linger
