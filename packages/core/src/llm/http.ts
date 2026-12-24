/**
 * One HTTP exchange with a host: an idle timeout, abort that closes the connection at once,
 * and no redirect that could carry the key to another origin.
 */
import { AppError } from "@meatfirewall/shared"
import { hostFailure } from "./errors.ts"

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export interface Exchange {
  response: Response
  /** The body in chunks, under the idle timeout. */
  body(): AsyncGenerator<Uint8Array>
  text(): Promise<string>
  /** Closes the connection. Always call it. */
  close(): void
}

export interface HttpOptions {
  fetch: FetchLike
  now: () => number
  idleTimeoutMs: number
  signal?: AbortSignal
  /** For messages: the host's name, never the full address. */
  host: string
}

const stopped = () => new AppError("aborted", "Stopped")

export function retryAfterMs(headers: Headers, now: number): number | undefined {
  const ms = Number(headers.get("retry-after-ms") ?? NaN)
  if (Number.isFinite(ms) && ms >= 0) return ms
  const value = headers.get("retry-after")
  if (!value) return
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

export async function exchange(
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  opts: HttpOptions,
): Promise<Exchange> {
  const { signal, host, idleTimeoutMs } = opts
  if (signal?.aborted) throw stopped()
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, idleTimeoutMs)
  }
  const onAbort = () => controller.abort()
  signal?.addEventListener("abort", onAbort, { once: true })
  const close = () => {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
    controller.abort()
  }
  // The underlying error is dropped on purpose: fetch errors can quote the address and headers.
  const failure = () =>
    signal?.aborted
      ? stopped()
      : timedOut
        ? new AppError("timeout", `${host} sent nothing for too long.`)
        : new AppError("network", `Could not reach ${host}, or the connection dropped. Check the address and your network.`)

  /** Races a read against abort and timeout, so neither waits on the transport. */
  const guarded = <T>(work: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const fail = () => reject(failure())
      // Handlers go on first: `work` is already running and must never reject unheard.
      work.then(resolve, fail).finally(() => controller.signal.removeEventListener("abort", fail))
      if (controller.signal.aborted) return fail()
      controller.signal.addEventListener("abort", fail, { once: true })
    })

  try {
    let target = url
    let response: Response
    for (let hop = 0; ; hop++) {
      arm()
      response = await guarded(opts.fetch(target, { ...init, redirect: "manual", signal: controller.signal }))
      clearTimeout(timer)
      if (response.status < 300 || response.status >= 400) break
      const location = response.headers.get("location")
      const next = location ? URL.parse(location, target) : null
      // Only 307 and 308 keep the method and body.
      if (hop >= 3 || !next || next.origin !== new URL(url).origin || (response.status !== 307 && response.status !== 308))
        throw new AppError("invalid_url", `${host} redirected the request elsewhere. Enter the final address instead.`, {
          status: response.status,
        })
      target = next.href
    }

    async function* body(): AsyncGenerator<Uint8Array> {
      const reader = response.body?.getReader()
      if (!reader) return
      try {
        for (;;) {
          arm()
          const { done, value } = await guarded(reader.read())
          clearTimeout(timer)
          if (done) return
          yield value
        }
      } finally {
        clearTimeout(timer)
        reader.cancel().catch(() => {})
      }
    }
    const text = async () => {
      const decoder = new TextDecoder()
      let out = ""
      for await (const chunk of body()) {
        out += decoder.decode(chunk, { stream: true })
        if (out.length > 20_000_000) break
      }
      return out + decoder.decode()
    }

    if (response.status >= 400) {
      const raw = await text()
      let parsed: unknown = raw
      try {
        parsed = JSON.parse(raw)
      } catch {}
      const should = response.headers.get("x-should-retry")
      throw hostFailure(response.status, parsed, {
        retryAfterMs: retryAfterMs(response.headers, opts.now()),
        shouldRetry: should === "true" ? true : should === "false" ? false : undefined,
      })
    }
    return { response, body, text, close }
  } catch (err) {
    close()
    throw err
  }
}
