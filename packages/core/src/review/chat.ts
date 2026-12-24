// The reviewer chat (plan §4.7): a conversation per PR and file, one answer at a
// time per PR with later messages queued, streamed, stoppable, with read-only repo
// tools. Every stored message ends in a final status: each turn finalizes exactly
// once. Messages a dead process left open are closed by the store when it opens.
import {
  AppError,
  canChat,
  isLargeFile,
  toAppError,
  type ChatMessage,
  type LlmContent,
  type LlmMessage,
  type LlmRequest,
  type PRRecord,
} from "@meatfirewall/shared"
import type { Params, Result } from "../server/dispatch.ts"
import { createRepoTools, type RepoTools, type ToolResult } from "../repo/tools.ts"
import { diffOf, fileHistory, loadHistory, loadPR, requirePR, type History, type PRData } from "./data.ts"
import { awaitSessions, bounded, callModel, realSleep, withBackoff, type Reply } from "./llm-call.ts"
import { resolveModel, type Model } from "./models.ts"
import { MOVE_TOOL, moveLabel, parseMove, withoutMoveLabel } from "./move.ts"
import {
  CHARS_PER_TOKEN,
  CHAT_SYSTEM,
  cut,
  fileList,
  askedHeading,
  commitsBlock,
  HISTORY_BUDGET,
  MAX_TOOL_CALLS,
  prHeader,
  renderBrief,
} from "./prompts.ts"
import type { ReviewDeps } from "./types.ts"
import type { Wrap } from "./untrusted.ts"

/** From here on every result says how many calls are left. */
const FEW_CALLS = 8
const MAX_LENGTH_RETRIES = 3
/** Reasoning past this is not kept. */
const MAX_REASONING = 200_000
/** Characters a tool result is never cut below. */
const MIN_RESULT = 500
const CUT = "\n[... cut to fit the model's context ...]"
const OMITTED = "[omitted to fit the model's context]"
/** All of these are shown to the person under the answer. */
const TRUNCATED = "The answer was cut off"
const CUT_OFF = `${TRUNCATED} because it reached the model's reply limit. Ask it to continue to get the rest.`
const CUT_OFF_EMPTY = "The model reached its reply limit before writing an answer. Ask a narrower question, or choose a lower effort."
const NO_TOOLS = "This model could not use tools here, so it answered without reading the repository."
const NO_EFFORT = "This host refused the effort setting, so the model's default was used."
const NEITHER =
  "This host refused tools and the effort setting, so it answered without reading the repository, at the model's default effort."
const NO_COMMIT = "The host did not give the pull request's latest commit, so this was answered without reading the repository."

/** What the answer had to do without, or "". */
function without(missing: { tools: boolean; effort: boolean; commit: boolean }): string {
  if (missing.tools) return missing.effort ? NEITHER : NO_TOOLS
  return [missing.commit ? NO_COMMIT : "", missing.effort ? NO_EFFORT : ""].filter(Boolean).join(" ")
}
const OTHERS_BUDGET = 6_000
const SAVE_EVERY_CHARS = 800
const TOOL_TIMEOUT_MS = 30_000

interface Item {
  user: ChatMessage
  model: Model
  mayMove: boolean
}
interface Turn {
  item: Item
  answer: ChatMessage
  controller: AbortController
  finished: boolean
  done: Promise<void>
}
/** One per PR: a running answer and what waits behind it. */
interface Thread {
  queue: Item[]
  active?: Turn
}

const sizeOf = (c: LlmContent): number =>
  c.type === "text"
    ? c.text.length
    : c.type === "tool_result"
      ? c.content.length
      : c.type === "tool_call"
        ? JSON.stringify(c.input ?? {}).length + c.name.length
        : JSON.stringify(c.blocks ?? "").length
const messageSize = (m: LlmMessage) => m.content.reduce((n, c) => n + sizeOf(c), 0)
const textMessage = (role: LlmMessage["role"], text: string): LlmMessage => ({ role, content: [{ type: "text", text }] })

/** At most about `max` characters. A wrapped block keeps its closing marker. */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text
  const end = text.lastIndexOf("\n</untrusted-")
  const tail = end < 0 ? "" : text.slice(end)
  return `${text.slice(0, Math.max(0, max - tail.length - CUT.length))}${CUT}${tail}`
}

/**
 * Fits the conversation into `budget` characters. Earlier turns go first, whole
 * (they are plain text, so no tool pair can be split); then old tool output in the
 * current turn is blanked, and last the newest results are cut short, keeping every
 * call with its result.
 */
export function fitMessages(history: LlmMessage[][], current: LlmMessage[], budget: number): LlmMessage[] {
  const size = (ms: LlmMessage[]) => ms.reduce((n, m) => n + messageSize(m), 0)
  let used = size(current) + history.reduce((n, turn) => n + size(turn), 0)
  let from = 0
  while (used > budget && from < history.length) used -= size(history[from++]!)
  const out = [...current]
  for (let i = 0; used > budget && i < out.length - 1; i++) {
    const message = out[i]!
    if (!message.content.some((c) => c.type === "tool_result")) continue
    const content = message.content.map((c): LlmContent => (c.type === "tool_result" ? { ...c, content: OMITTED } : c))
    used -= messageSize(message) - messageSize({ ...message, content })
    out[i] = { ...message, content }
  }
  const newest = out.at(-1)
  const results = newest?.content.flatMap((c) => (c.type === "tool_result" ? [c.content.length] : [])) ?? []
  if (newest && used > budget && results.length) {
    const each = Math.max(MIN_RESULT, Math.floor((results.reduce((a, b) => a + b, 0) - (used - budget)) / results.length))
    out[out.length - 1] = {
      ...newest,
      content: newest.content.map((c): LlmContent => (c.type === "tool_result" ? { ...c, content: shorten(c.content, each) } : c)),
    }
  }
  const kept = history.slice(from).flat()
  const all = [...kept, ...out]
  // Two user messages in a row (an unanswered question) become one.
  const merged: LlmMessage[] = []
  for (const m of all) {
    const last = merged.at(-1)
    if (last && last.role === "user" && m.role === "user")
      merged[merged.length - 1] = { role: "user", content: [...last.content, ...m.content] }
    else merged.push(m)
  }
  if (from > 0 && merged[0])
    merged[0] = {
      ...merged[0],
      content: [{ type: "text", text: "[Earlier messages were left out to fit the model's context.]" }, ...merged[0].content],
    }
  return merged
}

export function createChat(deps: ReviewDeps, wrap: Wrap) {
  const threads = new Map<string, Thread>()
  const repoCache = new Map<string, { key: string; tools: RepoTools }>()
  const running = new Set<Promise<void>>()
  const sleep = deps.sleep ?? realSleep
  const idleMs = deps.idleTimeoutMs ?? 300_000
  let lastTime = 0
  let counter = 0
  let closed = false

  const now = () => (lastTime = Math.max(deps.clock.now(), lastTime + 1))
  const newId = () => `msg_${deps.clock.now().toString(36)}_${(counter++).toString(36)}_${crypto.randomUUID().slice(0, 8)}`

  /** Never resurrects a removed PR, and a failing store cannot wedge the queue. */
  function save(message: ChatMessage): void {
    try {
      deps.store.putMessage({ ...message })
      deps.events.emit("chat.updated", { prId: message.prId, message: { ...message } })
    } catch (err) {
      // not_found: the PR was deleted meanwhile, so there is nothing to keep.
      const { code } = toAppError(err)
      if (code !== "not_found") deps.logger.error("chat message not saved", { prId: message.prId, code })
    }
  }

  function finalize(turn: Turn, status: "done" | "stopped" | "error", error?: string): void {
    if (turn.finished) return
    turn.finished = true
    turn.answer = { ...turn.answer, status, error }
    save(turn.answer)
  }

  // ------------------------------------------------------------ context

  function otherQuestions(prId: string, path: string): string {
    const messages = deps.store.listOtherUserMessages
      ? deps.store.listOtherUserMessages(prId, path)
      : deps.store
          .listMessages(prId)
          .filter((m) => m.role === "user" && m.path !== path && m.status === "done")
          .sort((a, b) => a.createdAt - b.createdAt)
    const lines = messages.map((m) => `- [${m.path}] ${m.text.replace(/\s+/g, " ").slice(0, 300)}`)
    let out = ""
    for (let i = lines.length - 1; i >= 0 && out.length + lines[i]!.length < OTHERS_BUDGET; i--) out = `${lines[i]}\n${out}`
    return out.trim()
  }

  /**
   * Our instructions, then what others wrote (the PR, the sessions, the code), stable parts first.
   * `scale` shrinks the sections for small context windows.
   */
  function systemParts(
    pr: PRRecord,
    data: PRData,
    history: History,
    path: string,
    chunkIndex: number | undefined,
    scale: number,
  ): LlmRequest["system"] {
    const file = data.files.find((f) => f.path === path)
    if (!file) throw new AppError("not_found", "That file is not part of the pull request.")
    const max = (n: number) => Math.floor(n * scale)
    const diff = diffOf(deps, data, file)
    const fileBrief = deps.store.getBrief(pr.id, path)
    let brief = fileBrief ? renderBrief(fileBrief) : "(no brief for this file yet)"
    let focus = diff ?? "(no text diff)"
    let label: { label: string; lines: string[] } | undefined
    let heading = "File in focus"

    if (diff && isLargeFile(file)) {
      const { preambleEnd, chunks } = deps.diff.chunkDiff(diff)
      const chunk = chunkIndex === undefined ? undefined : chunks[chunkIndex]
      if (chunk) {
        focus = deps.diff.chunkText(diff, preambleEnd, chunk)
        heading = `File in focus (large, reviewed in chunks). Review ONLY chunk ${chunk.index + 1} of ${chunks.length} unless asked otherwise`
        label = { label: `chunk ${chunk.index + 1}/${chunks.length}`, lines: deps.diff.changedLines(focus) }
        const title = fileBrief?.chunkTitles?.[chunk.index]
        if (title) brief += `\nCurrent chunk: ${title}`
      } else {
        focus = `${chunks.map((c) => `chunk ${c.index + 1}: ${c.header} (+${c.additions}/-${c.deletions})`).join("\n")}\n\n${diff}`
      }
    }

    const others = otherQuestions(pr.id, path)
    return [
      { text: CHAT_SYSTEM },
      {
        text: [
          "## Pull request",
          prHeader(wrap, pr, data, max(4000)),
          "## Changed files",
          wrap("file list", cut(fileList(data.files), max(8000))),
          history.origin === "written" ? askedHeading("written") : "## Authoring history",
          wrap("history digest", cut(history.digest || "(no authoring conversation was captured for this PR)", max(40_000))),
          ...(history.commits ? [commitsBlock(wrap, history.commits, max(HISTORY_BUDGET))] : []),
        ].join("\n\n"),
        cache: true,
      },
      {
        text: [
          "## Brief of the file in focus",
          wrap("brief", cut(brief, max(8000))),
          `## ${heading}`,
          wrap("file name", path),
          wrap("diff", cut(focus, max(60_000))),
          "## Which sessions edited this file",
          wrap("file history", cut(fileHistory(deps, pr.id, history, path, label), max(24_000))),
          ...(others ? ["## Questions the reviewer asked about other files", wrap("earlier questions", others)] : []),
        ].join("\n\n"),
        cache: true,
      },
    ]
  }

  const userText = (m: ChatMessage) => (m.chunkIndex === undefined ? m.text : `[About chunk ${m.chunkIndex + 1}]\n${m.text}`)

  /** Earlier turns of the thread, each a question with its answer. */
  function earlierTurns(user: ChatMessage): LlmMessage[][] {
    const turns: LlmMessage[][] = []
    for (const m of deps.store.listMessages(user.prId, user.path).sort((a, b) => a.createdAt - b.createdAt)) {
      if (m.id === user.id || m.status === "queued" || m.status === "streaming" || m.createdAt > user.createdAt) continue
      if (m.role === "user") turns.push([textMessage("user", userText(m))])
      else if (m.text.trim() && turns.at(-1)?.length === 1) {
        // Shown a move as text, the model writes one instead of calling the tool.
        const said = withoutMoveLabel(m.text)
        if (!said) {
          turns.pop()
          continue
        }
        // Say when it was cut off, or the model takes it for whole.
        const text =
          m.status === "done" && m.error?.startsWith(TRUNCATED)
            ? `${m.text.trimEnd()}\n\n[This answer was cut off at the token limit.]`
            : said
        turns.at(-1)!.push(textMessage("assistant", text))
      }
    }
    return turns
  }

  // ------------------------------------------------------------ one turn

  /** Only the instructions are the system prompt. The rest leads the first user message. */
  function assemble(parts: LlmRequest["system"], messages: LlmMessage[]): Pick<LlmRequest, "system" | "messages"> {
    const [instructions, ...context] = parts
    const [first, ...rest] = messages
    const blocks = context.map((p): LlmContent => ({ type: "text", text: p.text, cache: p.cache }))
    return { system: [instructions!], messages: [{ role: "user", content: [...blocks, ...first!.content] }, ...rest] }
  }

  async function runTool(repo: RepoTools, name: string, input: unknown, signal: AbortSignal): Promise<ToolResult> {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(TOOL_TIMEOUT_MS)])
    try {
      return await bounded(repo.run(name, input, limited), limited, TOOL_TIMEOUT_MS)
    } catch {
      if (signal.aborted) throw new AppError("aborted", "Stopped")
      return { content: `${name.slice(0, 40)} timed out.`, isError: true }
    }
  }

  async function answer(turn: Turn): Promise<void> {
    const { user, model } = turn.item
    const signal = turn.controller.signal
    // A question asked right after adding the PR would otherwise get neither code search nor history.
    await awaitSessions(deps, user.prId, signal)
    if (signal.aborted) throw new AppError("aborted", "Stopped")
    const pr = requirePR(deps, user.prId)
    const data = await loadPR(deps, pr, { tolerateDiffs: true })
    const headSha = data.details?.headSha
    let repo: RepoTools | undefined
    if (model.info?.tools !== false && headSha) {
      const repoKey = `${headSha}\0${pr.directory ?? ""}`
      const cached = repoCache.get(pr.id)
      if (cached && cached.key === repoKey) repo = cached.tools
      else {
        repo = createRepoTools({ runner: deps.tools, github: deps.github, pr, headSha, directory: pr.directory })
        repoCache.set(pr.id, { key: repoKey, tools: repo })
      }
    }

    const window = model.info?.contextWindow ?? undefined
    let maxTokens = Math.min(deps.store.getSettings().chat.maxTokens, model.info?.maxOutput ?? Infinity)
    if (window) maxTokens = Math.min(maxTokens, Math.max(1024, Math.floor(window / 3)))
    // Characters left for system and messages. Unbounded when the host does not say.
    let budget = window ? Math.max(4000, (window - maxTokens - 1000) * CHARS_PER_TOKEN) : Infinity
    const mayMove = turn.item.mayMove && model.info?.tools !== false
    const tools = [...(repo?.definitions ?? []), ...(mayMove ? [MOVE_TOOL] : [])]
    const toolsSize = tools.length ? JSON.stringify(tools).length : 0
    const systemSize = (s: LlmRequest["system"]) => s.reduce((n, p) => n + p.text.length, 0)

    // Once per answer: reading the sessions is the slow part.
    const authoring = await loadHistory(deps, pr, data.files, data.details)
    const system = (): LlmRequest["system"] => {
      let parts = systemParts(pr, data, authoring, user.path, user.chunkIndex, 1)
      const room = budget * 0.7
      for (let scale = Math.min(1, room / systemSize(parts)); systemSize(parts) > room && scale > 0.02; scale *= 0.6) {
        parts = systemParts(pr, data, authoring, user.path, user.chunkIndex, scale)
      }
      return parts
    }
    let parts = system()
    const history = earlierTurns(user)
    const current: LlmMessage[] = [textMessage("user", userText(user))]

    const missing = { tools: model.info?.tools === false, effort: false, commit: model.info?.tools !== false && !headSha }
    let calls = 0
    let lengthRetries = 0
    let unsaved = 0
    const append = (delta: string) => {
      if (turn.finished) return
      turn.answer = { ...turn.answer, text: turn.answer.text + delta }
      deps.events.emit("chat.delta", { prId: user.prId, path: user.path, messageId: turn.answer.id, delta })
      unsaved += delta.length
      if (unsaved >= SAVE_EVERY_CHARS) {
        unsaved = 0
        save(turn.answer)
      }
    }

    // Not saved on the way: it is long, and goes to the disk with the text.
    let thinkingSince: number | undefined
    const think = (delta: string) => {
      const reasoning = turn.answer.reasoning ?? ""
      if (turn.finished || reasoning.length >= MAX_REASONING) return
      thinkingSince ??= deps.clock.now()
      const reasoningMs = Math.max(0, deps.clock.now() - thinkingSince)
      turn.answer = { ...turn.answer, reasoning: reasoning + delta, reasoningMs }
      deps.events.emit("chat.reasoning", { prId: user.prId, path: user.path, messageId: turn.answer.id, delta, reasoningMs })
    }

    // Each round with tool calls spends at least one of the turn's calls; the two
    // spare rounds let the model answer after being told the limit is reached.
    for (let round = 0; round < MAX_TOOL_CALLS + 2; round++) {
      const messages = fitMessages(history, current, budget - systemSize(parts) - toolsSize)
      let emitted = false
      let separator = turn.answer.text ? "\n\n" : ""
      let thoughtSeparator = turn.answer.reasoning ? "\n\n" : ""
      let reply: Reply
      try {
        const request: LlmRequest = {
          modelId: model.ref.modelId,
          effort: model.ref.effort,
          ...assemble(parts, messages),
          tools: tools.length ? tools : undefined,
          maxTokens,
          showReasoning: true,
        }
        const onText = (delta: string) => {
          if (!delta) return
          emitted = true
          append(separator + delta)
          separator = ""
        }
        const onReasoning = (delta: string) => {
          think(thoughtSeparator + delta)
          thoughtSeparator = ""
        }
        reply = await withBackoff(
          () =>
            deps.llm.limit(
              model.ref.connectionId,
              () => callModel(model.client, request, { signal, idleMs, quietMs: deps.quietTimeoutMs, onText, onReasoning }),
              signal,
            ),
          signal,
          sleep,
          () => !emitted,
        )
      } catch (err) {
        const e = toAppError(err)
        if (e.code !== "llm_context_too_long" || emitted || lengthRetries >= MAX_LENGTH_RETRIES) throw e
        lengthRetries++
        budget = Math.floor(Math.min(budget, systemSize(parts) + toolsSize + messages.reduce((n, m) => n + messageSize(m), 0)) / 2)
        parts = system()
        round--
        continue
      }

      missing.tools ||= reply.refused?.tools === true
      missing.effort ||= reply.refused?.effort === true
      const note = without(missing)

      if (reply.stop === "refusal") return finalize(turn, "error", "The model declined to answer.")
      if (reply.stop === "max_tokens")
        return finalize(turn, "done", [turn.answer.text.trim() ? CUT_OFF : CUT_OFF_EMPTY, note].filter(Boolean).join(" "))
      if (reply.calls.length === 0) {
        if (!turn.answer.text.trim()) return finalize(turn, "error", "The model returned an empty answer.")
        return finalize(turn, "done", note || undefined)
      }

      // What the results of this round may take together. Older ones can be blanked for them.
      const used = current.reduce(
        (n, m) => n + m.content.reduce((a, c) => a + (c.type === "tool_result" ? OMITTED.length : sizeOf(c)), 0),
        0,
      )
      const room = budget - systemSize(parts) - toolsSize - used - messageSize(reply.assistant)
      const perResult = Math.max(MIN_RESULT, Math.floor(room / reply.calls.length) - 200)
      const results: LlmContent[] = []
      for (const call of reply.calls) {
        calls++
        const move = mayMove && call.name === MOVE_TOOL.name ? parseMove(call.input, data.files) : undefined
        if (typeof move === "object") {
          // Moving ends the answer: what follows belongs to the new place.
          if (turn.finished) return
          append(`${turn.answer.text ? "\n\n" : ""}${moveLabel(move)}`)
          finalize(turn, "done", note || undefined)
          deps.events.emit("review.move", { prId: user.prId, path: user.path, chunkIndex: user.chunkIndex, move })
          return
        }
        const result = move
          ? { content: move, isError: true }
          : !repo
            ? { content: "No tools are available.", isError: true }
            : calls > MAX_TOOL_CALLS
              ? { content: "The tool limit for this answer is reached. Answer now with what you have.", isError: true }
              : await runTool(repo, call.name, call.input, signal)
        const left = MAX_TOOL_CALLS - calls
        const few = left > 0 && left <= FEW_CALLS ? `\n[${left} more file reads or searches for this answer]` : ""
        results.push({
          type: "tool_result",
          id: call.id,
          content: wrap("tool result", shorten(result.content, perResult)) + few,
          isError: result.isError,
        })
      }
      current.push(reply.assistant, { role: "user", content: results })
    }
    finalize(turn, "error", "The model kept calling tools without answering.")
  }

  // ------------------------------------------------------------ queue

  function begin(thread: Thread, item: Item): void {
    const turn: Turn = {
      item,
      answer: {
        id: newId(),
        prId: item.user.prId,
        path: item.user.path,
        chunkIndex: item.user.chunkIndex,
        role: "assistant",
        text: "",
        status: "streaming",
        model: item.model.ref,
        createdAt: now(),
      },
      controller: new AbortController(),
      finished: false,
      done: Promise.resolve(),
    }
    thread.active = turn
    save(turn.answer)
    turn.done = (async () => {
      await Promise.resolve()
      try {
        await answer(turn)
      } catch (err) {
        const e = toAppError(err)
        if (turn.controller.signal.aborted) finalize(turn, "stopped")
        else finalize(turn, "error", e.message.slice(0, 400))
      } finally {
        finalize(turn, "error", "The answer ended unexpectedly.")
        // After a stop the thread may already be on a newer turn.
        if (thread.active === turn) {
          thread.active = undefined
          advance(thread)
        }
      }
    })()
    running.add(turn.done)
    void turn.done.finally(() => running.delete(turn.done))
  }

  function advance(thread: Thread): void {
    const next = thread.queue.shift()
    if (!next) return
    // Re-stamp so that question, answer, then the rest of the queue stay in order.
    next.user = { ...next.user, status: "done", createdAt: now() }
    save(next.user)
    begin(thread, next)
    for (const item of thread.queue) {
      item.user = { ...item.user, createdAt: now() }
      save(item.user)
    }
  }

  async function send(input: Params<"chat.send">): Promise<Result<"chat.send">> {
    if (closed) throw new AppError("aborted", "MeatFirewall is shutting down.")
    // No await in this function: messages keep the order they were sent in.
    const pr = requirePR(deps, input.prId)
    if (!input.text.trim()) throw new AppError("invalid_input", "Write a message first.")
    const chatModel = deps.store.getSettings().chatModel
    const model = resolveModel(deps, pr, input.model ?? chatModel ?? undefined)
    if (!canChat(model.client.connection))
      throw new AppError("invalid_input", `${model.client.connection.name} only writes briefs. Choose another model to chat.`)
    // A model that is only for chat must not write this pull request's briefs.
    if (input.model && !chatModel) deps.store.updatePR(pr.id, (p) => ({ ...p, reviewModel: input.model }))
    let thread = threads.get(pr.id)
    if (!thread) threads.set(pr.id, (thread = { queue: [] }))
    const busy = thread.active !== undefined
    const user: ChatMessage = {
      id: newId(),
      prId: pr.id,
      path: input.path,
      chunkIndex: input.chunkIndex,
      role: "user",
      text: input.text,
      status: busy ? "queued" : "done",
      createdAt: now(),
    }
    deps.store.putMessage({ ...user })
    deps.events.emit("chat.updated", { prId: pr.id, message: { ...user } })
    const item: Item = { user, model, mayMove: input.mayMove === true }
    if (busy) thread.queue.push(item)
    else begin(thread, item)
    return { message: user }
  }

  /** Stops the running answer, or withdraws this file's queued messages when another file's is running. */
  function stop({ prId, path }: Params<"chat.stop">): void {
    const thread = threads.get(prId)
    const turn = thread?.active
    if (!thread || !turn) return
    if (path !== undefined && turn.item.user.path !== path) {
      for (const item of thread.queue.filter((i) => i.user.path === path)) save({ ...item.user, status: "stopped" })
      thread.queue = thread.queue.filter((i) => i.user.path !== path)
      return
    }
    // Finalized here, so the partial answer is kept even if the host ignores the abort.
    finalize(turn, "stopped")
    turn.controller.abort()
    thread.active = undefined
    advance(thread)
  }

  /** Ends everything for a PR. `keep` records that it stopped; a PR being removed gets no more writes. */
  function drop(prId: string, keep: boolean): void {
    repoCache.delete(prId)
    const thread = threads.get(prId)
    if (!thread) return
    const turn = thread.active
    if (keep) {
      for (const item of thread.queue) save({ ...item.user, status: "stopped" })
      if (turn) finalize(turn, "stopped")
    } else if (turn) turn.finished = true
    thread.queue = []
    thread.active = undefined
    turn?.controller.abort()
    threads.delete(prId)
  }

  return {
    async list({ prId, path }: Params<"chat.list">): Promise<Result<"chat.list">> {
      requirePR(deps, prId)
      const live = threads.get(prId)?.active?.answer
      // Some of its text may still wait in the event buffer, to arrive after this reply and be
      // shown twice. Any other event sends the buffer first. Nothing may be awaited from here on.
      if (live && (path === undefined || live.path === path)) deps.events.emit("chat.updated", { prId, message: { ...live } })
      return {
        messages: deps.store
          .listMessages(prId, path)
          .map((m) => (live && m.id === live.id ? { ...live } : m))
          .sort((a, b) => a.createdAt - b.createdAt),
      }
    },
    send,
    stop,
    /** With `keep`, what was written of an answer stays, as if stopped. */
    forget: (prId: string, keep = false) => drop(prId, keep),
    close(): void {
      closed = true
      for (const prId of [...threads.keys()]) drop(prId, true)
    },
    async idle(): Promise<void> {
      while (running.size) await Promise.allSettled([...running])
    },
  }
}
