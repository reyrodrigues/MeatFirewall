/** A local host that plays synthetic streams, and an Llm wired to it. */
import { AppError, type Connection, type LlmClient, type LlmEvent, type LlmRequest } from "@meatfirewall/shared"
import { createLlm, type LlmOptions } from "../../src/llm/index.ts"

export const fixture = (name: string) => Bun.file(new URL(`../../../../fixtures/1D/${name}`, import.meta.url)).text()

export interface Seen {
  method: string
  path: string
  headers: Headers
  body: any
  signal: AbortSignal
}
export type Handler = (req: Seen, n: number) => Response | Promise<Response>

export function fakeHost(handler: Handler) {
  const seen: Seen[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const raw = await request.text()
      const entry: Seen = {
        method: request.method,
        path: url.pathname + url.search,
        headers: request.headers,
        body: raw ? JSON.parse(raw) : undefined,
        signal: request.signal,
      }
      seen.push(entry)
      return handler(entry, seen.length)
    },
  })
  return { url: `http://127.0.0.1:${server.port}/v1`, seen, stop: () => server.stop(true) }
}

/** An event stream sent in pieces of `size` bytes, so that no boundary is a convenient one. */
export function sse(text: string, size = 7, opts: { hang?: boolean } = {}): Response {
  const bytes = new TextEncoder().encode(text)
  let at = 0
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (at >= bytes.length) {
          if (opts.hang) return new Promise<void>(() => {})
          return controller.close()
        }
        controller.enqueue(bytes.slice(at, (at += size)))
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}
export const play = async (name: string, size?: number) => sse(await fixture(name), size)
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers })

export const KEY = "sk-test-0123456789"

export function setup(url: string, over: Partial<Connection> = {}, options: Partial<LlmOptions> & { key?: string | null } = {}) {
  const connection: Connection = {
    id: "c1",
    name: "Test host",
    kind: "openai-compatible",
    presetId: "custom",
    baseUrl: url,
    hasKey: true,
    createdAt: 0,
    ...over,
  }
  const connections = new Map([[connection.id, connection]])
  const logs: string[] = []
  const slept: number[] = []
  const log = (msg: string, data?: Record<string, unknown>) => void logs.push(`${msg} ${JSON.stringify(data ?? {})}`)
  const { key = KEY, ...rest } = options
  const llm = createLlm({
    getConnection: (id) => connections.get(id),
    clock: { now: () => Date.now() },
    logger: { info: log, warn: log, error: log },
    sleep: async (ms) => void slept.push(ms),
    ...rest,
  })
  if (key !== null) llm.setSecret(connection.id, key)
  return { llm, connections, connection, logs, slept, client: (): LlmClient => llm.client(connection.id) }
}

export const request = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  modelId: "m1",
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: "SECRET-PROMPT" }] }],
  maxTokens: 4000,
  ...over,
})

export async function collect(events: AsyncIterable<LlmEvent>) {
  const out: LlmEvent[] = []
  for await (const e of events) out.push(e)
  return out
}
export const done = (events: LlmEvent[]) => events.find((e) => e.type === "done") as Extract<LlmEvent, { type: "done" }>
export const textOf = (events: LlmEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")

export async function failure(events: AsyncIterable<LlmEvent>): Promise<{ error: AppError; events: LlmEvent[] }> {
  const out: LlmEvent[] = []
  try {
    for await (const e of events) out.push(e)
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    return { error, events: out }
  }
  throw new Error("expected the stream to fail")
}
