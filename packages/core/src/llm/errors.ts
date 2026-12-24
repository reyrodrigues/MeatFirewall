/**
 * Turns what a host says into the app's error codes. A host's own words are only matched against,
 * never copied into an error or a log: they can repeat the key, the prompt or code.
 */
import { AppError, type ErrorCode } from "@meatfirewall/shared"

/** A failure reported by a host, before it is classified. `text` must not leave this module's callers. */
export class HostFailure extends Error {
  constructor(
    readonly info: {
      /** 0 for an error reported inside a stream. */
      status: number
      text?: string
      type?: string
      code?: string
      param?: string
      retryAfterMs?: number
      shouldRetry?: boolean
    },
  ) {
    super("host failure")
    this.name = "HostFailure"
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined)

/** Reads the error shapes in use: `{error:{…}}`, `{error:"…"}`, `[{error}]`, `{message}`, `{detail}`. */
export function hostFailure(status: number, body: unknown, extra: { retryAfterMs?: number; shouldRetry?: boolean } = {}): HostFailure {
  const root = (Array.isArray(body) ? body[0] : body) as Record<string, any> | string | undefined
  if (typeof root === "string") return new HostFailure({ status, text: root.slice(0, 4000), ...extra })
  const err = (root?.error && typeof root.error === "object" ? root.error : root) as Record<string, any> | undefined
  const parts = [
    err?.message,
    err?.detail,
    err?.msg,
    err?.metadata?.raw,
    typeof root?.error === "string" ? root.error : undefined,
    root?.message,
  ]
  const text = parts
    .filter((p) => p !== undefined && p !== null)
    .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
    .join(" ")
    .slice(0, 4000)
  const code = str(err?.details?.error_code) ?? str(err?.code)
  // Errors inside a stream often give the HTTP status as their code.
  const coded = status === 0 && code && /^[45]\d\d$/.test(code) ? Number(code) : status
  return new HostFailure({ status: coded, text, type: str(err?.type) ?? str(err?.status), code, param: str(err?.param), ...extra })
}

const haystack = (f: HostFailure) => [f.info.text, f.info.type, f.info.code, f.info.param].filter(Boolean).join(" ").toLowerCase()

const CONTEXT =
  /context[ _-]?(length|window)|context_length_exceeded|too many (input )?tokens|prompt is too long|request_too_large|maximum context|exceeds? the (model'?s )?(maximum )?(context|token) limit|input is too long/
const BAD_KEY =
  /invalid[ _-]?(api[ _-]?key|x-api-key|authentication)|api[ _-]?key (is )?(not valid|invalid|incorrect)|incorrect api[ _-]?key|authentication_error|invalid_api_key/
const NO_MODEL =
  /model_not_found|model[^.]{0,120}?(not (be )?(found|exist)|does not exist|is not a valid|not a valid model|unknown model|no such model|is not available|not supported by this)|(unknown|invalid|no such) model|model not exist|not a valid model|^model:/
const BILLING =
  /insufficient[ _](quota|balance|credit|funds)|credit balance|billing[ _](error|hard[ _]limit)|payment required|enforced_spend_limit|spend limit/

/** Alibaba's hosts answer ordinary per-minute throttling with 429 `insufficient_quota`. */
export interface HostKind {
  quotaIsThrottling?: boolean
}

export function hostKind(presetId: string, baseUrl: string): HostKind {
  const host = URL.parse(baseUrl)?.hostname ?? ""
  return {
    quotaIsThrottling:
      presetId.startsWith("qwen") || /(^|[.-])dashscope[^.]*\.aliyuncs\.com$|\.maas\.(aliyuncs|qwencloudapi)\.com$/.test(host),
  }
}

const throttled = (f: HostFailure, kind: HostKind) =>
  Boolean(kind.quotaIsThrottling) && (f.info.status === 429 || f.info.status === 0) && /insufficient_quota/.test(haystack(f))

/** Error types and codes are short identifiers; anything else is dropped. */
const identifier = (v: string | undefined) => (v && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : undefined)

export function appErrorFor(f: HostFailure, host: string, kind: HostKind = {}): AppError {
  const { status, retryAfterMs } = f.info
  const text = haystack(f)
  const details = {
    ...(status ? { status } : {}),
    ...(identifier(f.info.type) ? { hostType: identifier(f.info.type) } : {}),
    ...(identifier(f.info.code) ? { hostCode: identifier(f.info.code) } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
  const at = status ? ` (HTTP ${status})` : ""
  const make = (code: ErrorCode, message: string) => new AppError(code, message, details)

  if (status === 401 || BAD_KEY.test(text)) return make("llm_auth", `${host} did not accept the API key${at}.`)
  if (throttled(f, kind)) return make("llm_rate_limit", `${host} is limiting how fast requests can be sent${at}. Try again shortly.`)
  if (status === 402 || (BILLING.test(text) && status !== 404))
    // llm_auth even on a 429: every other request would fail too, so the whole run stops.
    return make("llm_auth", `${host} says the account has no credit or has reached its spending limit${at}.`)
  if (status === 403) return make("llm_auth", `${host} refused access with this key${at}. Check the key's permissions and your plan.`)
  if (status === 429 || /rate_limit|too_many_requests|resource_exhausted/.test(text))
    return make("llm_rate_limit", `${host} is limiting how fast requests can be sent${at}. Try again shortly.`)
  if (status >= 500 || /overloaded|api_error|server_error|service_unavailable/.test(text))
    return make("llm_unavailable", `${host} is having trouble or is overloaded${at}. Try again shortly.`)
  if (status === 413 || CONTEXT.test(text)) return make("llm_context_too_long", `This request is too large for the model${at}.`)
  if (NO_MODEL.test(text)) return make("llm_model_not_found", `${host} does not offer that model${at}.`)
  if (status === 404) return make("invalid_url", `Nothing answered at this address${at}. Check the connection's address.`)
  if (status === 408) return make("timeout", `${host} timed out${at}.`)
  if (status === 400 || status === 422) return make("invalid_input", `${host} rejected the request${at}.`)
  return make("llm_unavailable", `${host} could not complete the request${at}.`)
}

/** Worth sending again, as long as nothing has been shown yet. */
export function retryable(f: HostFailure, kind: HostKind = {}): boolean {
  const { status, shouldRetry } = f.info
  if (throttled(f, kind)) return shouldRetry ?? true
  if (BILLING.test(haystack(f))) return false
  if (shouldRetry !== undefined) return shouldRetry
  if (status === 0) return /overloaded|rate_limit|api_error|server_error/.test(haystack(f))
  return status === 408 || status === 409 || status === 429 || status >= 500
}

/** A setting we sent that a host may refuse. */
export interface Optional {
  /** What gets remembered and left out next time. */
  id: string
  /** Names the host may use for it. */
  names: string[]
  /** For settings whose name is too common to match alone. */
  pattern?: RegExp
}

/** Which of the optional settings a 400 or 422 complains about. */
export function rejectedSetting(f: HostFailure, optional: Optional[]): string | undefined {
  if (f.info.status !== 400 && f.info.status !== 422) return
  const text = haystack(f)
  if (CONTEXT.test(text) || BAD_KEY.test(text)) return
  return optional.find((o) =>
    o.pattern ? o.pattern.test(text) : o.names.some((n) => new RegExp(`(^|[^a-z0-9_])${n}($|[^a-z0-9_])`, "i").test(text)),
  )?.id
}
