/** Anthropic Messages API over fetch. */
import { AppError, type LlmContent, type LlmEvent, type LlmRequest, type ModelInfo } from "@meatfirewall/shared"
import {
  assistant,
  count,
  HEARTBEAT,
  parseData,
  PROGRESS,
  toolInput,
  truncatedStream,
  unreadable,
  type Adapter,
  type Target,
} from "./adapter.ts"
import { hostFailure, type Optional } from "./errors.ts"

export const API_VERSION = "2026-10-21"
/** The API allows four cache markers; the latest ones cover the longest prefixes. */
const MAX_BREAKPOINTS = 4

type Block = Record<string, any>

const root = (t: Target) => (t.baseUrl.endsWith("/v1") ? t.baseUrl : `${t.baseUrl}/v1`)
/** Ids written by another host may use characters this API refuses. */
const toolId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_")
const isThinking = (b: Block) => b.type === "thinking" || b.type === "redacted_thinking"

function toBlocks(content: LlmContent[]): Block[] {
  const out: Block[] = []
  for (const c of content) {
    if (c.type === "text") {
      if (c.text) out.push({ type: "text", text: c.text, ...(c.cache ? { cache_control: { type: "ephemeral" } } : {}) })
    } else if (c.type === "tool_call") {
      const input = c.input && typeof c.input === "object" && !Array.isArray(c.input) ? c.input : {}
      out.push({ type: "tool_use", id: toolId(c.id), name: c.name, input })
    } else if (c.type === "tool_result") {
      out.push({ type: "tool_result", tool_use_id: toolId(c.id), content: c.content, ...(c.isError ? { is_error: true } : {}) })
    }
  }
  // Results must come first in the message that answers tool calls.
  return [...out.filter((b) => b.type === "tool_result"), ...out.filter((b) => b.type !== "tool_result")]
}

function toMessages(req: LlmRequest, dropThinking: boolean) {
  return req.messages.flatMap((m) => {
    const native = m.content.find((c) => c.type === "native" && c.adapter === "anthropic")
    // The provider's own blocks stand for the whole turn, byte for byte.
    let content = native?.type === "native" && Array.isArray(native.blocks) ? (native.blocks as Block[]) : toBlocks(m.content)
    if (dropThinking) content = content.filter((b) => !isThinking(b))
    return content.length ? [{ role: m.role, content }] : []
  })
}

export const anthropic: Adapter = {
  headers: (t): Record<string, string> => ({ "anthropic-version": API_VERSION, ...(t.key ? { "x-api-key": t.key } : {}) }),

  prepare(t, req, dropped) {
    const optional: Optional[] = []
    const maxTokens = t.model?.maxOutput ? Math.min(req.maxTokens, t.model.maxOutput) : req.maxTokens
    const history = toMessages(req, dropped.has("history_thinking"))
    // Markers in the messages count towards the same limit, and cover longer prefixes.
    const inMessages = history.flatMap((m) => m.content.filter((b) => b.cache_control))
    for (const block of inMessages.slice(0, -MAX_BREAKPOINTS)) delete block.cache_control
    const room = MAX_BREAKPOINTS - Math.min(inMessages.length, MAX_BREAKPOINTS)
    const cacheable = req.system.flatMap((s, i) => (s.cache && s.text ? [i] : []))
    const marked = cacheable.slice(Math.max(0, cacheable.length - room))
    const system = req.system.flatMap((s, i) =>
      s.text ? [{ type: "text", text: s.text, ...(marked.includes(i) ? { cache_control: { type: "ephemeral" } } : {}) }] : [],
    )
    const body: Record<string, unknown> = { model: req.modelId, max_tokens: maxTokens, stream: true }

    if (!dropped.has("thinking")) {
      // Newer models send empty thinking blocks unless asked for the summary.
      const display = req.showReasoning && !dropped.has("thinking_display")
      body.thinking = { type: "adaptive", ...(display ? { display: "summarized" } : {}) }
      // First, or a complaint about it would cost the thinking too.
      if (display) optional.push({ id: "thinking_display", names: ["display"] })
      optional.push({ id: "thinking", names: [], pattern: /adaptive thinking|thinking\.(type|adaptive)|thinking: extra inputs/ })
    }
    if (req.effort && !dropped.has(`effort:${req.effort}`)) {
      body.output_config = { effort: req.effort }
      optional.push({ id: `effort:${req.effort}`, names: ["effort", "output_config"] })
    }
    if (system.length) body.system = system
    body.messages = history
    if (history.some((m) => m.content.some(isThinking)))
      optional.push({
        id: "history_thinking",
        names: [],
        pattern: /bound to a different conversation|invalid `?signature`?|thinking`? blocks.*cannot be modified/,
      })
    const usedTools = history.some((m) => m.content.some((b) => b.type === "tool_use"))
    if (req.tools?.length && (usedTools || !dropped.has("tools"))) {
      const eager = !dropped.has("eager_input_streaming")
      body.tools = req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
        ...(eager ? { eager_input_streaming: true } : {}),
      }))
      if (eager) optional.push({ id: "eager_input_streaming", names: ["eager_input_streaming"] })
      if (!usedTools)
        optional.push({
          id: "tools",
          names: [],
          pattern: /(does not|doesn't) support (tool|function)|tools? (use )?(is|are) not supported/,
        })
    }
    return { url: `${root(t)}/messages`, body, optional }
  },

  async *events(sse, t): AsyncGenerator<LlmEvent> {
    const host = t.connection.name
    const blocks: Block[] = []
    const json: string[] = []
    let stop: string | undefined
    let finished = false
    const usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }
    const addUsage = (u: any) => {
      if (!u) return
      // Counts in later events are running totals, so they replace earlier ones.
      if (typeof u.input_tokens === "number") usage.input = count(u.input_tokens)
      if (typeof u.cache_creation_input_tokens === "number") usage.cacheWrite = count(u.cache_creation_input_tokens)
      if (typeof u.cache_read_input_tokens === "number") usage.cacheRead = count(u.cache_read_input_tokens)
      if (typeof u.output_tokens === "number") usage.output = count(u.output_tokens)
    }

    for await (const event of sse) {
      if (event.comment) {
        yield HEARTBEAT
        continue
      }
      const data = parseData(event, host)
      if (!data) continue
      const type = data.type ?? event.event
      if (type === "error" || event.event === "error") throw hostFailure(0, data)
      if (type === "message_start") addUsage(data.message?.usage)
      else if (type === "content_block_start") {
        const block = { ...data.content_block } as Block
        blocks[data.index] = block
        if (isThinking(block)) yield block.thinking ? { type: "reasoning", delta: block.thinking } : { type: "reasoning" }
        else if (block.type === "text" && block.text) yield { type: "text", delta: block.text }
      } else if (type === "content_block_delta") {
        const block = blocks[data.index]
        const d = data.delta ?? {}
        if (!block) throw unreadable(host)
        if (d.type === "text_delta") {
          block.text = (block.text ?? "") + d.text
          yield d.text ? { type: "text", delta: d.text } : HEARTBEAT
        } else if (d.type === "thinking_delta") {
          block.thinking = (block.thinking ?? "") + d.thinking
          yield d.thinking ? { type: "reasoning", delta: d.thinking } : { type: "reasoning" }
        } else {
          if (d.type === "signature_delta") block.signature = (block.signature ?? "") + d.signature
          else if (d.type === "input_json_delta") json[data.index] = (json[data.index] ?? "") + (d.partial_json ?? "")
          else if (d.type === "citations_delta") block.citations = [...(block.citations ?? []), d.citation]
          yield d.signature || d.partial_json || d.citation ? PROGRESS : HEARTBEAT
        }
      } else if (type === "content_block_stop") {
        const block = blocks[data.index]
        if (block?.type === "tool_use" && json[data.index] !== undefined) block.input = toolInput(json[data.index]!)
      } else if (type === "message_delta") {
        stop = data.delta?.stop_reason ?? stop
        addUsage(data.usage)
      } else if (type === "message_stop") {
        finished = true
        break
      } else if (type === "ping") yield HEARTBEAT
      // Event types added later are ignored.
    }

    if (!finished || !stop) throw truncatedStream(host)
    const mapped =
      stop === "end_turn" || stop === "stop_sequence"
        ? "end"
        : stop === "tool_use" || stop === "max_tokens" || stop === "refusal"
          ? stop
          : undefined
    if (!mapped) {
      if (stop === "model_context_window_exceeded")
        throw new AppError("llm_context_too_long", "The conversation no longer fits in this model.")
      throw new AppError("llm_unavailable", `${host} ended the reply in a way this app does not handle.`, { reason: "stop_reason" })
    }

    const present = blocks.filter(Boolean)
    const content: LlmContent[] = []
    for (const b of present) {
      if (b.type === "text" && b.text) content.push({ type: "text", text: b.text })
      // Calls from a cut-off or refused turn must not run, and must not stay in the history unanswered.
      else if (b.type === "tool_use" && mapped === "tool_use") content.push({ type: "tool_call", id: b.id, name: b.name, input: b.input })
    }
    for (const c of content) if (c.type === "tool_call") yield c
    if ((mapped === "end" || mapped === "tool_use") && present.some(isThinking)) {
      content.push({ type: "native", adapter: "anthropic", blocks: present.filter((b) => b.type !== "text" || b.text) })
    }
    yield {
      type: "done",
      stop: mapped,
      usage: {
        inputTokens: usage.input + usage.cacheWrite + usage.cacheRead,
        outputTokens: usage.output,
        cachedInputTokens: usage.cacheRead,
      },
      assistant: assistant(content),
    }
  },

  async listModels(t, getJson) {
    const models: ModelInfo[] = []
    let after: string | undefined
    for (let page = 0; page < 20; page++) {
      const res = (await getJson(`${root(t)}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`)) as any
      if (!Array.isArray(res?.data)) throw unreadable(t.connection.name)
      for (const m of res.data) {
        if (typeof m?.id !== "string") continue
        const effort = m.capabilities?.effort
        models.push({
          connectionId: t.connection.id,
          id: m.id,
          name: typeof m.display_name === "string" ? m.display_name : m.id,
          contextWindow: count(m.max_input_tokens) || null,
          maxOutput: count(m.max_tokens) || null,
          efforts: effort?.supported ? ["low", "medium", "high", "xhigh", "max"].filter((l) => effort[l]?.supported) : [],
          // The API does not report a default.
          defaultEffort: null,
          tools: null,
        })
      }
      if (!res.has_more || !res.last_id) break
      after = res.last_id
    }
    return models
  },
}
