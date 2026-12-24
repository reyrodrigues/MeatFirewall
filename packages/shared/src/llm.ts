import { z } from "zod"
import type { ErrorCode } from "./errors.ts"

/** "cli" is a coding agent installed on this computer. It has no address and no key: it uses its own sign-in. */
export const connectionKind = z.enum(["anthropic", "openai-compatible", "cli"])
export type ConnectionKind = z.infer<typeof connectionKind>

/** A configured LLM host. The key is never part of this: only whether one is saved. */
export const connection = z.object({
  id: z.string(),
  name: z.string(),
  kind: connectionKind,
  /** Provider catalogue preset, or "custom". */
  presetId: z.string(),
  /** Empty for a "cli" connection. */
  baseUrl: z.string(),
  hasKey: z.boolean(),
  manualModels: z.array(z.string()).optional(),
  maxParallel: z.number().int().min(1).max(8).optional(),
  zdrOnly: z.boolean().optional(),
  lastTest: z.object({ at: z.number(), ok: z.boolean(), latencyMs: z.number().optional(), message: z.string().optional() }).optional(),
  createdAt: z.number(),
})
export type Connection = z.infer<typeof connection>

/** The coding agents write briefs only. Chat needs our own tools, and voice is part of the chat. */
export const canChat = (c: Pick<Connection, "kind">): boolean => c.kind !== "cli"

/** null means the host did not say. Never guess. */
export const modelInfo = z.object({
  connectionId: z.string(),
  id: z.string(),
  name: z.string(),
  contextWindow: z.number().nullable(),
  maxOutput: z.number().nullable(),
  /** Effort levels in ascending order; empty when the model has none. */
  efforts: z.array(z.string()),
  defaultEffort: z.string().nullable(),
  tools: z.boolean().nullable(),
})
export type ModelInfo = z.infer<typeof modelInfo>

export interface LlmTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type LlmContent =
  /** `cache` marks the end of a prefix worth caching, as on a system part. */
  | { type: "text"; text: string; cache?: boolean }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; content: string; isError?: boolean }
  /** Provider blocks replayed verbatim to the adapter that produced them. */
  | { type: "native"; adapter: ConnectionKind; blocks: unknown }

export interface LlmMessage {
  role: "user" | "assistant"
  content: LlmContent[]
}

export interface LlmRequest {
  modelId: string
  effort?: string
  /** Stable parts first. `cache` marks the end of a prefix worth caching. */
  system: { text: string; cache?: boolean }[]
  messages: LlmMessage[]
  tools?: LlmTool[]
  /** Includes reasoning tokens. */
  maxTokens: number
  /** Someone reads along. Some hosts leave the reasoning out unless asked for it. */
  showReasoning?: boolean
}

export interface LlmUsage {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
}

export type LlmEvent =
  | { type: "text"; delta: string }
  /** `delta` is missing when the host says only that the model is thinking. */
  | { type: "reasoning"; delta?: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "done"; stop: "end" | "max_tokens" | "tool_use" | "refusal"; usage: LlmUsage; assistant: LlmMessage }

export interface LlmTestResult {
  ok: boolean
  latencyMs: number
  model?: string
  error?: { code: ErrorCode; message: string }
}

/** One connected host. Failures are thrown as AppError with an llm_* code, or "aborted". */
export interface LlmClient {
  readonly connection: Connection
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>
  stream(req: LlmRequest, signal?: AbortSignal): AsyncIterable<LlmEvent>
  test(modelId?: string, signal?: AbortSignal): Promise<LlmTestResult>
}
