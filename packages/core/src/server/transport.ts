/** Newline-delimited JSON-RPC 2.0 over injectable streams. */
import type { Logger } from "../ports.ts"
import { RPC_APP_ERROR, RPC_INVALID_REQUEST, RPC_PARSE_ERROR, RpcError, type Dispatch } from "./dispatch.ts"
import { errorInfo, safeError } from "./errors.ts"
import type { CoreEventBus } from "./events.ts"
import type { ProtocolOutput } from "./logging.ts"

export interface ServeOptions {
  input: AsyncIterable<Uint8Array | string>
  output: ProtocolOutput
  dispatch: Dispatch
  logger: Logger
  /** Forwarded to the client as notifications named after the event. */
  events?: CoreEventBus
  /** Longer request lines are rejected. */
  maxLineBytes?: number
  requestTimeoutMs?: number
  /** Stop reading requests while this much output is waiting to be written. */
  highWaterChars?: number
  /** How long to wait for running requests once the input ends or close() is called. */
  drainTimeoutMs?: number
  /** The same, while a `submit.*` request is running: cutting one off leaves GitHub in doubt. */
  submitDrainTimeoutMs?: number
}

export interface Server {
  /** Resolves when the input has ended (or close() was called) and responses are written. */
  done: Promise<void>
  close(): void
}

type Id = string | number | null

/**
 * Publishing has effects on GitHub, so it is never reported as timed out while it may still land.
 * A chunk brief is a model call, which may rightly take longer too.
 */
const NO_TIMEOUT = /^(submit\.|briefs\.chunk$)/

export function serve(opts: ServeOptions): Server {
  const { output, dispatch, logger } = opts
  const maxLine = opts.maxLineBytes ?? 64 * 1024 * 1024
  const timeoutMs = opts.requestTimeoutMs ?? 120_000
  const highWater = opts.highWaterChars ?? 8 * 1024 * 1024
  const writer = createWriter(output, logger)
  const running = new Set<Promise<void>>()
  const publishing = new Set<Promise<unknown>>()

  const respond = (id: Id, body: { result: unknown } | { error: unknown }) => writer.send({ jsonrpc: "2.0", id, ...body })
  const fail = (id: Id, rpcCode: number, code: string, message: string) =>
    respond(id, { error: { code: rpcCode, message, data: { code } } })

  async function handle(line: string): Promise<void> {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      return fail(null, RPC_PARSE_ERROR, "invalid_input", "That was not valid JSON")
    }
    const req = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
    const hasId = typeof req === "object" && req !== null && "id" in req
    const idOk = !hasId || req.id === null || typeof req.id === "string" || typeof req.id === "number"
    if (typeof req !== "object" || req === null || Array.isArray(req) || req.jsonrpc !== "2.0" || typeof req.method !== "string" || !idOk) {
      return fail(null, RPC_INVALID_REQUEST, "invalid_input", "Invalid request")
    }
    const id = req.id as Id
    const method = req.method
    try {
      const work = dispatch(method, req.params)
      if (/^submit\./.test(method)) {
        const held: Promise<unknown> = work.catch(() => {}).finally(() => publishing.delete(held))
        publishing.add(held)
      }
      const result = NO_TIMEOUT.test(method) ? await work : await withTimeout(work, timeoutMs)
      if (hasId) respond(id, { result })
    } catch (err) {
      if (!hasId) return
      if (err instanceof RpcError) return fail(id, err.rpcCode, err.code, err.message)
      const safe = safeError(err)
      if (safe.code === "internal") logger.error("request failed", { method, ...errorInfo(err) })
      fail(id, RPC_APP_ERROR, safe.code, safe.message)
    }
  }

  const start = (line: string) => {
    if (!line.trim()) return
    const task: Promise<void> = handle(line)
      .catch((err) => logger.error("transport failure", errorInfo(err)))
      .finally(() => running.delete(task))
    running.add(task)
  }

  let stop!: () => void
  const stopped = new Promise<"stop">((resolve) => (stop = () => resolve("stop")))
  const unsubscribe = opts.events?.subscribe((event, payload) => writer.send({ jsonrpc: "2.0", method: event, params: payload }))

  const read = async () => {
    const lines = createLineSplitter(maxLine, start, () => fail(null, RPC_PARSE_ERROR, "invalid_input", "Request is too large"))
    const iterator = opts.input[Symbol.asyncIterator]()
    for (;;) {
      const next = await Promise.race([iterator.next(), stopped])
      if (next === "stop") return
      if (next.done) return lines.end()
      // Do not start more work while the client is not reading what it already asked for.
      if (writer.pending() > highWater) await Promise.race([writer.idle(), stopped])
      lines.push(typeof next.value === "string" ? Buffer.from(next.value) : next.value)
    }
  }

  const done = (async () => {
    try {
      await read()
    } catch (err) {
      logger.error("input failed", errorInfo(err))
    }
    // The host kills the core 3 s after closing its input, so leave time to close the store.
    const drainMs = opts.drainTimeoutMs ?? 1000
    if (publishing.size)
      await withTimeout(Promise.all(publishing), opts.submitDrainTimeoutMs ?? 90_000).catch(() =>
        logger.warn("gave up waiting for a publish"),
      )
    await withTimeout(Promise.all(running), drainMs).catch(() => logger.warn("gave up waiting for requests"))
    opts.events?.flush()
    unsubscribe?.()
    // The process must be able to exit even if the client has stopped reading.
    await withTimeout(writer.idle(), drainMs).catch(() => logger.warn("gave up writing responses"))
  })()

  return { done, close: stop }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new RpcError(RPC_APP_ERROR, "timeout", "The request took too long")), ms)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** Splits on newline bytes, so UTF-8 sequences cut between chunks decode correctly. */
function createLineSplitter(max: number, onLine: (line: string) => void, onTooLong: () => void) {
  let parts: Uint8Array[] = []
  let size = 0
  let discarding = false
  const take = (tail: Uint8Array) => {
    const tooLong = !discarding && size + tail.length > max
    if (tooLong) onTooLong()
    else if (!discarding) onLine(Buffer.concat([...parts, tail]).toString("utf8"))
    parts = []
    size = 0
    discarding = false
  }
  return {
    push(chunk: Uint8Array) {
      let from = 0
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
        take(chunk.subarray(from, at))
        from = at + 1
      }
      const rest = chunk.subarray(from)
      if (!rest.length || discarding) return
      if (size + rest.length > max) {
        onTooLong()
        parts = []
        size = 0
        discarding = true
        return
      }
      parts.push(rest.slice())
      size += rest.length
    },
    end() {
      if (size) take(new Uint8Array())
    },
  }
}

/** One whole line per write, in order, waiting for drain when the stream asks. */
function createWriter(output: ProtocolOutput, logger: Logger) {
  const queue: string[] = []
  let queued = 0
  let pumping: Promise<void> | undefined
  let broken = false

  // Without a listener, a closed pipe would crash the process.
  const onError = () => {
    broken = true
    output.once("error", onError)
  }
  output.once("error", onError)

  const drained = () =>
    new Promise<void>((resolve) => {
      const names = ["drain", "error", "close"]
      const finish = (...args: unknown[]) => {
        for (const name of names) output.off(name, finish)
        if (args[0] instanceof Error) broken = true
        resolve()
      }
      for (const name of names) output.once(name, finish)
    })

  async function pump() {
    // Yield once so that `pumping` is assigned before the loop can finish.
    await Promise.resolve()
    try {
      while (queue.length && !broken) {
        const line = queue.shift()!
        queued -= line.length
        if (!output.write(line)) await drained()
      }
    } catch (err) {
      broken = true
      logger.error("output failed", errorInfo(err))
    }
    if (broken) {
      queue.length = 0
      queued = 0
    }
    pumping = undefined
  }

  return {
    send(message: unknown) {
      if (broken) return
      let line: string
      try {
        line = `${JSON.stringify(message)}\n`
      } catch (err) {
        logger.error("could not serialise a message", errorInfo(err))
        return
      }
      queue.push(line)
      queued += line.length
      pumping ??= pump()
    },
    pending: () => queued,
    idle: async () => {
      while (pumping) await pumping
    },
  }
}
