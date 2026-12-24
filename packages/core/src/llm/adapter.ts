/** What the two wire adapters provide to the client. */
import { AppError, type Connection, type LlmEvent, type LlmMessage, type LlmRequest, type ModelInfo } from "@meatfirewall/shared"
import type { ProviderPreset } from "@meatfirewall/shared/catalogue"
import type { Optional } from "./errors.ts"
import type { SseEvent } from "./sse.ts"

export interface Target {
  connection: Connection
  preset: ProviderPreset
  /** Checked and normalised. */
  baseUrl: string
  key: string | undefined
  /** What the host has reported about the requested model, if the list has been read. */
  model?: ModelInfo
}

export interface Prepared {
  url: string
  body: Record<string, unknown>
  /** Settings in this body that may be left out if the host refuses them. */
  optional: Optional[]
}

export interface Adapter {
  headers(target: Target): Record<string, string>
  prepare(target: Target, req: LlmRequest, dropped: ReadonlySet<string>): Prepared
  /** Ends with exactly one "done", or throws. A stream without the host's finish marker throws. */
  events(sse: AsyncIterable<SseEvent>, target: Target, req: LlmRequest): AsyncGenerator<LlmEvent>
  listModels(target: Target, getJson: (url: string) => Promise<unknown>): Promise<ModelInfo[]>
}

export const truncatedStream = (host: string) =>
  new AppError("llm_unavailable", `The reply from ${host} stopped before it was finished.`, { reason: "no_finish" })

export const unreadable = (host: string) =>
  new AppError("llm_unavailable", `${host} sent a reply that could not be read.`, { reason: "unreadable" })

/** Undefined for a cut-off last event; throws for anything else that is not a JSON object. */
export function parseData(event: SseEvent, host: string): Record<string, any> | undefined {
  try {
    const value = JSON.parse(event.data)
    if (value && typeof value === "object") return value
  } catch {
    if (event.unterminated) return
  }
  throw unreadable(host)
}

/** Tool arguments as an object. Unusable JSON is passed on marked, so the tool can answer with an error. */
export function toolInput(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {}
  return { INVALID_JSON: raw }
}

export const assistant = (content: LlmMessage["content"]): LlmMessage => ({ role: "assistant", content })

export const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

/** Ascending; names we do not know keep their reported order, at the end. */
export function sortEfforts(levels: unknown): string[] {
  if (!Array.isArray(levels)) return []
  const rank = (l: string) => EFFORT_ORDER.indexOf(l) + 1 || EFFORT_ORDER.length + 1
  return [...new Set(levels.filter((l): l is string => typeof l === "string" && !!l))].sort((a, b) => rank(a) - rank(b))
}

/**
 * The host is still there but sent nothing to show (a ping, a comment, an empty delta).
 * Passed on so that no timer upstream takes a long thinking phase for a dead connection.
 * It is one object so that the client can tell it apart: it must not stop a retry.
 */
export const HEARTBEAT: Extract<LlmEvent, { type: "reasoning" }> = Object.freeze({ type: "reasoning" })
/**
 * The model produced something that is not shown (part of a tool call, a signature). Unlike a
 * heartbeat it proves the model is at work. Like one, it does not stop a retry.
 */
export const PROGRESS: Extract<LlmEvent, { type: "reasoning" }> = Object.freeze({ type: "reasoning" })

/** How long a stream may carry nothing but heartbeats before it is given up. */
export const QUIET_LIMIT_MS = 20 * 60_000
export const quietError = (ms: number): AppError =>
  new AppError(
    "timeout",
    `The model host kept the connection open for ${Math.round(ms / 60_000)} minutes without sending anything, so the request was given up.`,
  )

/** What the request asked for that the host would not take. */
export interface Refused {
  tools: boolean
  effort: boolean
}

// Beside the `done` event rather than in it: the event's shape is the shared contract.
const refusals = new WeakMap<LlmEvent, Refused>()
export const noteRefused = (done: LlmEvent, refused: Refused): void => void refusals.set(done, refused)
export const refusedBy = (done: LlmEvent): Refused | undefined => refusals.get(done)
