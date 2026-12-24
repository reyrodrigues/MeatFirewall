/** `createLlm`: connections, keys in memory, retries, the parallel limit and the connection test. */
import {
  AppError,
  type Connection,
  type LlmClient,
  type LlmEvent,
  type LlmRequest,
  type LlmTestResult,
  type ModelInfo,
} from "@meatfirewall/shared"
import { checkBaseUrl, presetFor } from "@meatfirewall/shared/catalogue"
import type { Clock, Llm, Logger, ToolRunner } from "../ports.ts"
import { sleep as defaultSleep } from "../server/async.ts"
import {
  HEARTBEAT,
  noteRefused,
  parseData,
  PROGRESS,
  QUIET_LIMIT_MS,
  quietError,
  unreadable,
  type Adapter,
  type Target,
} from "./adapter.ts"
import { anthropic } from "./anthropic.ts"
import { createCli } from "./cli.ts"
import { appErrorFor, HostFailure, hostFailure, hostKind, rejectedSetting, retryable } from "./errors.ts"
import { exchange, type FetchLike } from "./http.ts"
import { createLimiter } from "./limiter.ts"
import { openaiCompatible } from "./openai.ts"
import { parseSse } from "./sse.ts"

export interface LlmOptions {
  getConnection(id: string): Connection | undefined
  /** Runs the coding agents of "cli" connections. */
  tools?: Pick<ToolRunner, "resolve" | "run">
  fetch?: FetchLike
  clock: Clock
  logger: Logger
  /** Longest silence from a host before giving up. */
  idleTimeoutMs?: number
  /** Longest a connection test may see nothing but keep-alives. */
  quietTimeoutMs?: number
  /** Attempts after the first, for failures before any output. */
  maxRetries?: number
  /** A host asking us to wait longer than this gets an error instead. */
  maxRetryWaitMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

const ADAPTERS: Partial<Record<Connection["kind"], Adapter>> = { anthropic, "openai-compatible": openaiCompatible }
const adapterOf = (t: Target): Adapter => ADAPTERS[t.connection.kind]!
/** Room for a model that thinks before it answers. */
const TEST_TOKENS = 1024

export function createLlm(options: LlmOptions): Llm {
  const { getConnection, clock, logger } = options
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const idleTimeoutMs = options.idleTimeoutMs ?? 180_000
  const maxRetries = options.maxRetries ?? 2
  const maxWait = options.maxRetryWaitMs ?? 60_000
  const sleep = options.sleep ?? defaultSleep

  /** `address` is bound when first known, so a key never follows a connection to a new one. */
  const secrets = new Map<string, { value: string; address?: string }>()
  const clients = new Map<string, LlmClient>()
  const models = new Map<string, { address: string; byId: Map<string, ModelInfo> }>()
  /** Settings a host refused, per connection, address and model. */
  const refused = new Map<string, Set<string>>()

  const limiter = createLimiter((id) => {
    const c = getConnection(id)
    return c ? (c.maxParallel ?? presetFor(c).defaultParallel) : 3
  })

  const addressOf = (c: Connection): string | undefined => {
    const checked = checkBaseUrl(c.baseUrl)
    return checked.ok ? checked.url : undefined
  }

  /** The connection as it is now, so a client held by a caller never uses a removed key. */
  function target(id: string, modelId?: string): Target {
    const connection = getConnection(id)
    if (!connection) {
      secrets.delete(id)
      clients.delete(id)
      models.delete(id)
      throw new AppError("no_model", "That connection no longer exists. Choose a model again.")
    }
    const preset = presetFor(connection)
    // Its own sign-in and no address: nothing here to check.
    if (connection.kind === "cli") return { connection, preset, baseUrl: "", key: undefined }
    const checked = checkBaseUrl(connection.baseUrl)
    if (!checked.ok) throw new AppError("invalid_url", checked.reason)
    let secret = secrets.get(id)
    if (secret) {
      secret.address ??= checked.url
      if (secret.address !== checked.url) {
        secrets.delete(id)
        secret = undefined
        throw new AppError("no_model", `The address of ${connection.name} changed. Enter its API key again.`)
      }
    }
    if (!secret && (preset.keyRequired || connection.hasKey))
      throw new AppError("no_model", `${connection.name} has no API key. Add one in Settings.`)
    const cached = models.get(id)
    if (cached && cached.address !== checked.url) models.delete(id)
    const model = modelId === undefined ? undefined : models.get(id)?.byId.get(modelId)
    return { connection, preset, baseUrl: checked.url, key: secret?.value, model }
  }

  const cliFor = (t: Target) => {
    if (t.connection.kind !== "cli") return undefined
    if (!t.preset.cli || !options.tools) throw new AppError("no_model", `${t.connection.name} cannot be used here. Choose another model.`)
    return createCli({ tool: t.preset.cli, name: t.preset.name, connectionId: t.connection.id, tools: options.tools, logger })
  }

  const http = (t: Target, signal?: AbortSignal) => ({
    fetch: doFetch,
    now: () => clock.now(),
    idleTimeoutMs,
    signal,
    host: t.connection.name,
  })

  const kindOf = (t: Target) => hostKind(t.preset.id, t.baseUrl)

  /** Errors leave this module as AppError, with nothing of the host's text in them. */
  const publicError = (err: unknown, t: Target, signal?: AbortSignal): AppError => {
    if (signal?.aborted) return new AppError("aborted", "Stopped")
    if (err instanceof AppError) return err
    if (err instanceof HostFailure) return appErrorFor(err, t.connection.name, kindOf(t))
    return unreadable(t.connection.name)
  }

  /** Waits and reports true when a failure is worth another attempt. */
  async function backOff(err: unknown, t: Target, attempt: number, signal?: AbortSignal): Promise<boolean> {
    const failure = err instanceof HostFailure ? err : undefined
    const network = err instanceof AppError && err.code === "network"
    if (!(network || (failure && retryable(failure, kindOf(t)))) || attempt >= maxRetries || signal?.aborted) return false
    const asked = failure?.info.retryAfterMs
    if (asked !== undefined && asked > maxWait) return false
    const ms = asked ?? Math.min(500 * 2 ** attempt, 8000)
    logger.warn("llm retry", { connectionId: t.connection.id, status: failure?.info.status ?? 0, attempt: attempt + 1, waitMs: ms })
    await sleep(ms, signal)
    return true
  }

  const pushedBack = (err: unknown, t: Target) =>
    err instanceof HostFailure &&
    (err.info.status === 429 || err.info.status >= 500 || (err.info.status === 0 && retryable(err, kindOf(t))))

  async function getJson(t: Target, url: string, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await exchange(
          url,
          { method: "GET", headers: { accept: "application/json", ...adapterOf(t).headers(t) } },
          http(t, signal),
        )
        try {
          const raw = await res.text()
          try {
            return JSON.parse(raw)
          } catch {
            throw new AppError("invalid_url", `${t.connection.name} did not answer like an API. Check the connection's address.`)
          }
        } finally {
          res.close()
        }
      } catch (err) {
        if (!(await backOff(err, t, attempt, signal))) throw err
      }
    }
  }

  async function listModels(id: string, signal?: AbortSignal): Promise<ModelInfo[]> {
    const t = target(id)
    const cli = cliFor(t)
    const manual = (t.connection.manualModels ?? []).map((m) => m.trim()).filter(Boolean)
    let listed: ModelInfo[] = []
    if (cli) listed = await cli.listModels(signal)
    else if (t.preset.modelListing !== "manual") {
      try {
        listed = await adapterOf(t).listModels(t, (url) => getJson(t, url, signal))
      } catch (err) {
        const error = publicError(err, t, signal)
        // Hosts without a model list still work with typed ids.
        const noList = error.code === "invalid_url" && manual.length > 0
        if (!noList) throw error
      }
    }
    for (const modelId of manual) {
      if (listed.some((m) => m.id === modelId)) continue
      listed.push({
        connectionId: id,
        id: modelId,
        name: modelId,
        contextWindow: null,
        maxOutput: null,
        efforts: [],
        defaultEffort: null,
        tools: null,
      })
    }
    models.set(id, { address: t.baseUrl, byId: new Map(listed.map((m) => [m.id, m])) })
    return listed
  }

  async function* stream(id: string, req: LlmRequest, signal?: AbortSignal): AsyncGenerator<LlmEvent> {
    const t = target(id, req.modelId)
    const cli = cliFor(t)
    if (cli) return yield* cli.stream(req, signal)
    const adapter = adapterOf(t)
    // With tools apart: some hosts refuse a setting only for requests that carry them.
    const memoryKey = JSON.stringify([id, t.baseUrl, req.modelId, Boolean(req.tools?.length)])
    const dropped = new Set(refused.get(memoryKey))
    let shown = false

    for (let attempt = 0; ;) {
      const prepared = adapter.prepare(t, req, dropped)
      try {
        const res = await exchange(
          prepared.url,
          {
            method: "POST",
            headers: { "content-type": "application/json", accept: "text/event-stream", ...adapter.headers(t) },
            body: JSON.stringify(prepared.body),
          },
          http(t, signal),
        )
        try {
          const type = res.response.headers.get("content-type") ?? ""
          if (type.includes("json")) {
            // An error, or a whole reply, where a stream was asked for.
            const body = parseData({ event: "", data: await res.text() }, t.connection.name)
            if (body?.error) throw hostFailure(0, body)
            throw unreadable(t.connection.name)
          }
          if (type.includes("text/html"))
            throw new AppError("invalid_url", `${t.connection.name} answered with a web page. Check the connection's address.`)
          for await (const event of adapter.events(parseSse(res.body(), { comments: true }), t, req)) {
            if (signal?.aborted) throw new AppError("aborted", "Stopped")
            if (event !== HEARTBEAT && event !== PROGRESS) shown = true
            if (event.type === "done") {
              limiter.succeeded(id)
              // Also when the refusal is remembered from an earlier request.
              noteRefused(event, {
                tools: Boolean(req.tools?.length) && !("tools" in (prepared.body as object)),
                effort: Boolean(req.effort) && dropped.has(`effort:${req.effort}`),
              })
              // Remembered only once a request without it has worked. A broken history is about
              // this conversation, not about the model.
              const lasting = [...dropped].filter((s) => s !== "history_thinking")
              if (lasting.length) refused.set(memoryKey, new Set(lasting))
            }
            yield event
          }
        } finally {
          res.close()
        }
        return
      } catch (err) {
        if (pushedBack(err, t)) limiter.penalize(id)
        if (!shown && !signal?.aborted) {
          const setting = err instanceof HostFailure ? rejectedSetting(err, prepared.optional) : undefined
          if (setting && !dropped.has(setting)) {
            dropped.add(setting)
            logger.info("llm retrying without a refused setting", { connectionId: id, modelId: req.modelId, setting })
            continue
          }
          if (await backOff(err, t, attempt, signal)) {
            attempt++
            continue
          }
        }
        const error = publicError(err, t, signal)
        if (error.code !== "aborted")
          logger.warn("llm request failed", { connectionId: id, modelId: req.modelId, code: error.code, status: error.details?.status })
        throw error
      }
    }
  }

  async function test(id: string, modelId?: string, signal?: AbortSignal): Promise<LlmTestResult> {
    const started = clock.now()
    const result = (error?: AppError): LlmTestResult => ({
      ok: !error,
      latencyMs: Math.max(0, clock.now() - started),
      ...(modelId ? { model: modelId } : {}),
      ...(error ? { error: { code: error.code, message: error.message } } : {}),
    })
    let t: Target | undefined
    try {
      t = target(id)
      const cli = cliFor(t)
      const check = async () => {
        if (cli) return cli.check(signal)
        const path = t!.preset.keyCheckPath
        if (path) await getJson(t!, `${t!.baseUrl}${path}`, signal)
        else if (t!.preset.modelListing === "manual") await getJson(t!, `${t!.baseUrl}/models`, signal)
        else await adapterOf(t!).listModels(t!, (url) => getJson(t!, url, signal))
      }
      if (modelId === undefined) {
        await check()
        return result()
      }
      try {
        const quiet = options.quietTimeoutMs ?? QUIET_LIMIT_MS
        let heard = clock.now()
        for await (const event of stream(
          id,
          {
            modelId,
            system: [],
            messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK." }] }],
            maxTokens: TEST_TOKENS,
          },
          signal,
        )) {
          // Only that it finishes matters, and that it does not just stay open.
          if (event !== HEARTBEAT) heard = clock.now()
          else if (clock.now() - heard >= quiet) throw quietError(quiet)
        }
        return result()
      } catch (err) {
        // A bare 404 can mean a wrong address or a wrong model: the model list tells them apart.
        if (err instanceof AppError && err.code === "invalid_url" && err.details?.status === 404) {
          const listing = await check().then(
            () => true,
            () => false,
          )
          if (listing) return result(new AppError("llm_model_not_found", `${t.connection.name} does not offer that model.`))
        }
        throw err
      }
    } catch (err) {
      return result(
        t ? publicError(err, t, signal) : err instanceof AppError ? err : new AppError("internal", "The test could not be run."),
      )
    }
  }

  return {
    client(connectionId) {
      target(connectionId)
      let client = clients.get(connectionId)
      if (!client) {
        client = {
          get connection() {
            const c = getConnection(connectionId)
            if (!c) throw new AppError("no_model", "That connection no longer exists. Choose a model again.")
            return c
          },
          listModels: (signal) => listModels(connectionId, signal),
          stream: (req, signal) => stream(connectionId, req, signal),
          test: (modelId, signal) => test(connectionId, modelId, signal),
        }
        clients.set(connectionId, client)
      }
      return client
    },

    limit: (connectionId, fn, signal) => limiter.run(connectionId, fn, signal),

    setSecret(connectionId, secret) {
      models.delete(connectionId)
      for (const key of refused.keys()) if ((JSON.parse(key) as string[])[0] === connectionId) refused.delete(key)
      const value = secret?.trim()
      if (!value) {
        secrets.delete(connectionId)
        return
      }
      // Checked here because fetch would quote a bad header value in its error.
      if (!/^[\x21-\x7e]+$/.test(value)) throw new AppError("invalid_input", "That API key has spaces or unusual characters in it.")
      const connection = getConnection(connectionId)
      secrets.set(connectionId, { value, address: connection && addressOf(connection) })
    },
  }
}
