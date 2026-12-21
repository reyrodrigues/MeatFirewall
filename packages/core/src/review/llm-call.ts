// One model request: collects the stream, never waits on a client that ignores its
// abort signal, and backs off on rate limits. The adapters already retry briefly;
// this waits longer for a host that is still limiting after that.
import type { ReviewDeps } from "./types.ts"
import { AppError, toAppError, type LlmClient, type LlmEvent, type LlmMessage, type LlmRequest } from "@meatfirewall/shared"
import { HEARTBEAT, QUIET_LIMIT_MS, quietError, refusedBy, type Refused } from "../llm/adapter.ts"

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>

export const realSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AppError("aborted", "Stopped"))
    const done = () => {
      signal.removeEventListener("abort", stop)
      resolve()
    }
    const timer = setTimeout(done, ms)
    const stop = () => {
      clearTimeout(timer)
      reject(new AppError("aborted", "Stopped"))
    }
    signal.addEventListener("abort", stop, { once: true })
  })

/** Resolves or rejects with the promise, or rejects when aborted or after `idleMs`. */
export function bounded<T>(promise: Promise<T>, signal: AbortSignal, idleMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    promise.catch(() => {})
    if (signal.aborted) return reject(new AppError("aborted", "Stopped"))
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", stop)
    }
    const stop = () => {
      finish()
      reject(new AppError("aborted", "Stopped"))
    }
    const timer = setTimeout(() => {
      finish()
      reject(new AppError("timeout", "The model host stopped responding."))
    }, idleMs)
    signal.addEventListener("abort", stop, { once: true })
    promise.then(
      (v) => {
        finish()
        resolve(v)
      },
      (e) => {
        finish()
        reject(e)
      },
    )
  })
}

export interface Reply {
  text: string
  calls: { id: string; name: string; input: unknown }[]
  stop: "end" | "max_tokens" | "tool_use" | "refusal"
  assistant: LlmMessage
  /** Set when the host would not take something the request asked for. */
  refused?: Refused
}

export interface CallOptions {
  signal: AbortSignal
  idleMs: number
  onText?: (delta: string) => void
  /** Longest stretch of nothing but keep-alives. */
  quietMs?: number
  /** For tests. */
  now?: () => number
}

export async function callModel(client: LlmClient, req: LlmRequest, opts: CallOptions): Promise<Reply> {
  if (opts.signal.aborted) throw new AppError("aborted", "Stopped")
  // Aborted on every way out, so an abandoned request does not keep running.
  const inner = new AbortController()
  const forward = () => inner.abort()
  opts.signal.addEventListener("abort", forward, { once: true })
  let iterator: AsyncIterator<LlmEvent> | undefined
  try {
    iterator = client.stream(req, inner.signal)[Symbol.asyncIterator]()
    let text = ""
    const calls: Reply["calls"] = []
    const quietMs = opts.quietMs ?? QUIET_LIMIT_MS
    const now = opts.now ?? Date.now
    let heard = now()
    for (;;) {
      const next = await bounded(iterator.next(), opts.signal, opts.idleMs)
      if (next.done) throw new AppError("llm_unavailable", "The model's reply ended early.")
      const event = next.value
      // Keep-alives reset the idle timer, so they need a limit of their own. If they stop, that timer takes over.
      if (event !== HEARTBEAT) heard = now()
      else if (now() - heard >= quietMs) throw quietError(quietMs)
      if (event.type === "text") {
        text += event.delta
        opts.onText?.(event.delta)
      } else if (event.type === "tool_call") calls.push({ id: event.id, name: event.name, input: event.input })
      else if (event.type === "done") return { text, calls, stop: event.stop, assistant: event.assistant, refused: refusedBy(event) }
    }
  } catch (err) {
    if (opts.signal.aborted) throw new AppError("aborted", "Stopped")
    throw toAppError(err)
  } finally {
    opts.signal.removeEventListener("abort", forward)
    inner.abort()
    iterator?.return?.()?.catch(() => {})
  }
}

export const RATE_LIMIT_ATTEMPTS = 3
const MAX_WAIT_MS = 60_000

/** Retries `llm_rate_limit`, honouring `details.retryAfterMs`. `mayRetry` guards partial output. */
export async function withBackoff<T>(fn: () => Promise<T>, signal: AbortSignal, sleep: Sleep, mayRetry: () => boolean = () => true): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const e = toAppError(err)
      if (e.code !== "llm_rate_limit" || attempt >= RATE_LIMIT_ATTEMPTS || !mayRetry()) throw e
      const asked = Number(e.details?.retryAfterMs)
      // Asking again before the host allows it only fails again.
      if (asked > MAX_WAIT_MS) throw e
      await sleep(asked > 0 ? asked : 2_000 * 2 ** (attempt - 1), signal)
    }
  }
}

/** Failures that every other file would hit too: stop, and say it once. */
export const isFatal = (err: AppError): boolean => err.code === "llm_auth" || err.code === "no_model" || err.code === "llm_model_not_found"

const DISCOVERY_LIMIT_MS = 20_000

/** Waits, within limits, for the PR's checkout and the sessions that wrote it to be found. */
export async function awaitSessions(deps: Pick<ReviewDeps, "discovery" | "discoveryTimeoutMs">, prId: string, signal: AbortSignal): Promise<void> {
  if (!deps.discovery) return
  await bounded(deps.discovery(prId), signal, deps.discoveryTimeoutMs ?? DISCOVERY_LIMIT_MS).catch(() => {})
}
