/** OpenAI-compatible chat completions over fetch, for every host that is not Anthropic's API. */
import { AppError, type LlmContent, type LlmEvent, type LlmRequest, type ModelInfo } from "@meatfirewall/shared"
import {
  assistant,
  count,
  HEARTBEAT,
  parseData,
  PROGRESS,
  sortEfforts,
  toolInput,
  truncatedStream,
  unreadable,
  type Adapter,
  type Target,
} from "./adapter.ts"
import { hostFailure, type Optional } from "./errors.ts"

/** What this adapter keeps in a `native` block: the parts of a turn the neutral shape cannot hold. */
export interface OpenAiNative {
  /** Reasoning is only sent back to the model that wrote it. */
  baseUrl: string
  model: string
  /** Fields to put back on the assistant message: reasoning_content, reasoning or reasoning_details. */
  reasoning?: Record<string, unknown>
  /** Mistral's thinking chunks, which live inside `content`. */
  thinkingChunks?: unknown[]
  /** Per tool call id: Gemini's thought signature and the like. */
  toolExtra?: Record<string, unknown>
}

type Message = Record<string, any>

function toMessages(t: Target, req: LlmRequest, replay: boolean): { messages: Message[]; replayed: boolean; usedTools: boolean } {
  const messages: Message[] = []
  let replayed = false
  let usedTools = false
  const system = req.system
    .map((s) => s.text)
    .filter(Boolean)
    .join("\n\n")
  if (system) messages.push({ role: "system", content: system })

  for (const m of req.messages) {
    const block = m.content.find((c) => c.type === "native" && c.adapter === "openai-compatible")
    const stored = block?.type === "native" ? (block.blocks as OpenAiNative) : undefined
    const native = stored && stored.baseUrl === t.baseUrl && stored.model === req.modelId ? stored : undefined
    // Plain text: hosts here do their own prefix caching and take no markers.
    const text = m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(m.role === "user" ? "\n\n" : "")

    for (const c of m.content) {
      if (c.type === "tool_result")
        messages.push({ role: "tool", tool_call_id: c.id, content: c.isError ? `Error: ${c.content}` : c.content })
    }
    if (m.role === "user") {
      if (text) messages.push({ role: "user", content: text })
      continue
    }
    const calls = m.content.flatMap((c) => {
      if (c.type !== "tool_call") return []
      usedTools = true
      const extra = native?.toolExtra?.[c.id]
      return [
        {
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
          ...(extra ? { extra_content: extra } : {}),
        },
      ]
    })
    const extras = replay && native?.reasoning ? native.reasoning : undefined
    const chunks = replay && native?.thinkingChunks?.length ? native.thinkingChunks : undefined
    if (extras || chunks) replayed = true
    if (!text && !calls.length && !chunks) continue
    messages.push({
      role: "assistant",
      content: chunks ? [...chunks, ...(text ? [{ type: "text", text }] : [])] : text || null,
      ...(calls.length ? { tool_calls: calls } : {}),
      ...extras,
    })
  }
  return { messages, replayed, usedTools }
}

const reasoned = (delta: string | undefined): LlmEvent => (delta ? { type: "reasoning", delta } : { type: "reasoning" })

/** Splits a leading `<think>…</think>` out of the answer, for hosts that do not separate reasoning. */
function thinkFilter() {
  let state: "start" | "inside" | "after" | "text" = "start"
  let held = ""
  return {
    push(delta: string): { text: string; reasoning: boolean; thought?: string } {
      if (state === "text") return { text: delta, reasoning: false }
      held += delta
      let thought = ""
      if (state === "start") {
        const lead = held.trimStart()
        if ("<think>".startsWith(lead)) return { text: "", reasoning: false }
        if (!lead.startsWith("<think>")) {
          state = "text"
          const text = held
          held = ""
          return { text, reasoning: false }
        }
        state = "inside"
        held = lead.slice("<think>".length)
      }
      if (state === "inside") {
        const end = held.indexOf("</think>")
        if (end < 0) {
          // The end may be the first part of the closing tag.
          const keep = "</think>".length - 1
          thought = held.slice(0, -keep)
          held = held.slice(-keep)
          return { text: "", reasoning: true, thought }
        }
        state = "after"
        thought = held.slice(0, end)
        held = held.slice(end + "</think>".length)
      }
      const text = held.trimStart()
      held = ""
      if (text) state = "text"
      return { text, reasoning: true, thought }
    },
    /** What was held back because it might have been the start of a tag. */
    end: () => (state === "start" ? held : ""),
  }
}

/** Streamed `reasoning_details` arrive in pieces that share an index. */
function mergeDetails(into: Message[], details: Message[]) {
  for (const d of details) {
    const found = into.find((x) => x.index === d.index && x.type === d.type && d.index !== undefined)
    if (!found) {
      into.push({ ...d })
      continue
    }
    for (const [key, value] of Object.entries(d)) {
      if (value === null || value === undefined) continue
      found[key] = (key === "text" || key === "summary") && typeof found[key] === "string" ? found[key] + value : value
    }
  }
}

const FINISH: Record<string, "end" | "max_tokens" | "tool_use" | "refusal"> = {
  stop: "end",
  eos: "end",
  end_turn: "end",
  stop_sequence: "end",
  length: "max_tokens",
  max_tokens: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "refusal",
  sensitive: "refusal",
}

const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_details"]

export const openaiCompatible: Adapter = {
  headers(t): Record<string, string> {
    if (!t.key) return {}
    return t.preset.auth === "api-key" ? { "api-key": t.key } : { authorization: `Bearer ${t.key}` }
  },

  prepare(t, req, dropped) {
    const { preset } = t
    const optional: Optional[] = []
    const body: Record<string, unknown> = { model: req.modelId, stream: true }

    let tokens = preset.maxTokensParam
    if (dropped.has(tokens)) tokens = tokens === "max_tokens" ? "max_completion_tokens" : "max_tokens"
    body[tokens] = t.model?.maxOutput ? Math.min(req.maxTokens, t.model.maxOutput) : req.maxTokens
    // Only a complaint about the name, not about the number, means "use the other one".
    optional.push({
      id: tokens,
      names: [],
      pattern: new RegExp(
        `(unsupported|not (supported|permitted|allowed)|unrecognized|unknown|extra)[^]{0,80}\\b${tokens}\\b|\\b${tokens}\\b[^]{0,80}(unsupported|not (supported|permitted|allowed)|extra inputs|use .max_)`,
      ),
    })

    if (preset.streamUsage && !dropped.has("stream_options")) {
      body.stream_options = { include_usage: true }
      optional.push({ id: "stream_options", names: ["stream_options", "include_usage"] })
    }
    if (req.effort && !dropped.has(`effort:${req.effort}`)) {
      if (preset.effort === "reasoning_object") body.reasoning = { effort: req.effort }
      else body.reasoning_effort = req.effort
      optional.push({ id: `effort:${req.effort}`, names: ["reasoning_effort", "reasoning\\.effort", "effort"] })
    }
    for (const [key, value] of Object.entries(preset.extraBody ?? {})) {
      if (dropped.has(key)) continue
      body[key] = value
      optional.push({ id: key, names: [key] })
    }
    // Privacy settings are never optional.
    if (t.connection.zdrOnly) Object.assign(body, preset.zdrBody)

    const { messages, replayed, usedTools } = toMessages(t, req, preset.replayReasoning && !dropped.has("history_reasoning"))
    body.messages = messages
    if (replayed) optional.push({ id: "history_reasoning", names: REASONING_FIELDS })

    if (req.tools?.length && (usedTools || !dropped.has("tools"))) {
      body.tools = req.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      }))
      if (!usedTools)
        optional.push({
          id: "tools",
          names: [],
          pattern:
            /function tools with reasoning_effort are not supported|(does not|doesn't) support (tool|function)|(tools?|function calling|tool (use|calling|choice))[^.]{0,20}(is|are)? ?not (supported|enabled)/,
        })
    }
    return { url: `${t.baseUrl}/chat/completions`, body, optional }
  },

  async *events(sse, t, req): AsyncGenerator<LlmEvent> {
    const host = t.connection.name
    const calls: { id: string; name: string; args: string; extra?: unknown; index?: number }[] = []
    const think = thinkFilter()
    let text = ""
    let thought = ""
    let thoughtField: "reasoning_content" | "reasoning" | undefined
    const details: Message[] = []
    let chunkThought = ""
    let refused = false
    let finish: string | undefined
    let usage: any

    const say = (piece: string) => {
      const out = think.push(piece)
      text += out.text
      const events: LlmEvent[] = []
      if (out.reasoning) events.push(reasoned(out.thought))
      if (out.text) events.push({ type: "text", delta: out.text })
      return events
    }

    for await (const event of sse) {
      if (event.data.trim() === "[DONE]") break
      // Comments (": keep-alive") and empty data lines.
      if (!event.data.trim()) {
        yield HEARTBEAT
        continue
      }
      const data = parseData(event, host)
      if (!data) continue
      if (data.error || event.event === "error") throw hostFailure(0, data)
      usage = data.usage ?? data.x_groq?.usage ?? data.choices?.[0]?.usage ?? usage
      const choice = data.choices?.find((c: any) => (c.index ?? 0) === 0)
      if (!choice) continue
      const delta = choice.delta ?? {}
      if (
        !delta.content &&
        !delta.reasoning_content &&
        !delta.reasoning &&
        !delta.reasoning_details &&
        !delta.refusal &&
        !choice.finish_reason
      )
        yield delta.tool_calls?.length ? PROGRESS : HEARTBEAT

      const field =
        typeof delta.reasoning_content === "string" ? "reasoning_content" : typeof delta.reasoning === "string" ? "reasoning" : undefined
      if (field && delta[field]) {
        thoughtField ??= field
        if (field === thoughtField) thought += delta[field]
        yield reasoned(field === thoughtField ? delta[field] : undefined)
      }
      if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length) {
        mergeDetails(details, delta.reasoning_details)
        // Hosts that send both repeat the same words in the plain field.
        yield reasoned(
          thoughtField
            ? undefined
            : delta.reasoning_details
                .map((d: any) => d?.text ?? d?.summary)
                .filter((t: unknown) => typeof t === "string")
                .join(""),
        )
      }
      if (typeof delta.content === "string") yield* say(delta.content)
      else if (Array.isArray(delta.content)) {
        for (const part of delta.content) {
          if (part?.type === "text") yield* say(part.text ?? "")
          else if (part?.type === "thinking") {
            const piece = Array.isArray(part.thinking) ? part.thinking.map((p: any) => p?.text ?? "").join("") : String(part.thinking ?? "")
            chunkThought += piece
            yield reasoned(piece)
          }
        }
      }
      if (typeof delta.refusal === "string" && delta.refusal) {
        refused = true
        text += delta.refusal
        yield { type: "text", delta: delta.refusal }
      }

      for (const piece of delta.tool_calls ?? []) {
        // Hosts that send no index start a new call with a new id.
        let call =
          typeof piece.index === "number"
            ? calls.findLast((c) => c.index === piece.index)
            : !piece.id || calls.at(-1)?.id === piece.id
              ? calls.at(-1)
              : undefined
        // Some reuse index 0 for every call.
        if (call && piece.id && call.id && call.id !== piece.id && piece.function?.name) call = undefined
        if (!call) {
          call = { id: "", name: "", args: "", index: piece.index }
          calls.push(call)
          yield { type: "reasoning" }
        } else if (piece.index !== undefined) call.index = piece.index
        if (piece.id) call.id ||= piece.id
        if (piece.function?.name) call.name ||= piece.function.name
        const args = piece.function?.arguments
        if (typeof args === "string") call.args += args
        else if (args && typeof args === "object") call.args = JSON.stringify(args)
        if (piece.extra_content) call.extra = piece.extra_content
      }
      if (choice.finish_reason) finish = String(choice.finish_reason)
    }

    if (!finish) throw truncatedStream(host)
    if (finish === "model_length" || finish === "model_context_window_exceeded")
      throw new AppError("llm_context_too_long", "The conversation no longer fits in this model.")
    let stop = FINISH[finish]
    if (!stop) throw new AppError("llm_unavailable", `${host} could not finish the reply.`, { reason: "stop_reason" })

    const rest = think.end()
    if (rest) {
      text += rest
      yield { type: "text", delta: rest }
    }
    if (refused) stop = "refusal"
    if (calls.some((c) => !c.name) && (stop === "tool_use" || stop === "end")) throw unreadable(host)
    // Several hosts report "stop" for a turn that asks for tools.
    if (stop === "end" && calls.length) stop = "tool_use"
    if (stop === "tool_use" && !calls.length) throw unreadable(host)

    const content: LlmContent[] = []
    if (text) content.push({ type: "text", text })
    const toolExtra: Record<string, unknown> = {}
    if (stop === "tool_use") {
      calls.forEach((c, i) => {
        // Ids must be unique across the conversation, so a made-up one counts earlier turns.
        const id = c.id || `call_${req.messages.length}_${i}`
        if (c.extra) toolExtra[id] = c.extra
        content.push({ type: "tool_call", id, name: c.name, input: toolInput(c.args) })
      })
      for (const c of content) if (c.type === "tool_call") yield c
    }

    const reasoning = details.length ? { reasoning_details: details } : thoughtField && thought ? { [thoughtField]: thought } : undefined
    const thinkingChunks = chunkThought ? [{ type: "thinking", thinking: [{ type: "text", text: chunkThought }] }] : undefined
    if ((stop === "end" || stop === "tool_use") && (reasoning || thinkingChunks || Object.keys(toolExtra).length)) {
      const native: OpenAiNative = { baseUrl: t.baseUrl, model: req.modelId, reasoning, thinkingChunks, toolExtra }
      content.push({ type: "native", adapter: "openai-compatible", blocks: native })
    }

    // Hosts that send no usage are reported as zero: the contract has no "unknown".
    const cached = count(usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? usage?.cached_tokens)
    yield {
      type: "done",
      stop,
      usage: { inputTokens: count(usage?.prompt_tokens), outputTokens: count(usage?.completion_tokens), cachedInputTokens: cached },
      assistant: assistant(content),
    }
  },

  async listModels(t, getJson) {
    const models: ModelInfo[] = []
    const origin = new URL(t.baseUrl).origin
    let url: string | undefined = `${t.baseUrl}/models`
    for (let page = 0; url && page < 20; page++) {
      const res = (await getJson(url)) as any
      const list = Array.isArray(res) ? res : (res?.data ?? res?.models)
      if (!Array.isArray(list)) throw unreadable(t.connection.name)
      for (const m of list) {
        const model = readModel(t, m)
        if (model) models.push(model)
      }
      const next: URL | null = typeof res?.links?.next === "string" ? URL.parse(res.links.next, url) : null
      url = next?.origin === origin ? next.href : undefined
    }
    return models
  },
}

const NOT_CHAT = ["embedding", "embeddings", "image", "audio", "moderation", "rerank", "transcribe", "video"]

/** Reads only what the host states; field names differ between hosts. */
function readModel(t: Target, m: any): ModelInfo | undefined {
  if (typeof m?.id !== "string") return
  if (NOT_CHAT.includes(m.type) || m.capabilities?.completion_chat === false) return
  const id = t.preset.id === "gemini" ? m.id.replace(/^models\//, "") : m.id
  const known = (...values: unknown[]) => values.map(count).find((v) => v > 0) ?? null
  const name = [m.display_name, m.name].find((v) => typeof v === "string" && v)
  const parameters: unknown = m.supported_parameters
  const tools = Array.isArray(parameters)
    ? parameters.includes("tools")
    : [m.capabilities?.function_calling, m.supports_tools].find((v) => typeof v === "boolean")
  const defaultEffort = m.reasoning?.default_effort ?? m.effort?.default_level
  return {
    connectionId: t.connection.id,
    id,
    name: name ?? id,
    contextWindow: known(m.context_length, m.context_window, m.max_context_length, m.max_input_tokens, m.metadata?.context_length),
    maxOutput: known(m.top_provider?.max_completion_tokens, m.max_completion_tokens, m.max_output_tokens),
    efforts: sortEfforts(m.reasoning?.supported_efforts ?? m.effort?.supported_levels),
    defaultEffort: typeof defaultEffort === "string" ? defaultEffort : null,
    tools: tools ?? null,
  }
}
