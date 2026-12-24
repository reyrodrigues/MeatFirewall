/**
 * Chat state for one CoreClient. It follows every thread it hears about, so switching file or
 * PR mid-answer cannot mix threads up or drop text. One instance per mounted pane.
 */
import type { ChatMessage, CoreClient, ModelRef } from "@meatfirewall/shared"

export interface Outgoing {
  id: string
  text: string
  chunkIndex?: number
}

export interface Thread {
  messages: readonly ChatMessage[]
  outbox: readonly Outgoing[]
  /** A question was accepted and nothing has come back for it yet. */
  awaiting: string | null
  loaded: boolean
  loadError: string | null
  /** The last send or stop that failed. */
  actionError: string | null
}

export const EMPTY_THREAD: Thread = { messages: [], outbox: [], awaiting: null, loaded: false, loadError: null, actionError: null }

export const threadKey = (prId: string, path: string) => `${prId}\u0000${path}`

const rank = (m: ChatMessage) => (m.status === "queued" ? 0 : m.status === "streaming" ? 1 : 2)
const terminal = (m: ChatMessage) => rank(m) === 2

/** Combine what we hold with a copy from the core. Never goes back to an earlier state. */
export function mergeMessage(held: ChatMessage | undefined, next: ChatMessage): ChatMessage {
  const merged = mergeText(held, next)
  // A copy from the disk may trail the reasoning that was streamed.
  const reasoning = [held, next].reduce((a, m) => ((m?.reasoning?.length ?? 0) > (a?.reasoning?.length ?? 0) ? m : a), merged)
  return !reasoning || reasoning === merged || reasoning.reasoning === merged.reasoning
    ? merged
    : { ...merged, reasoning: reasoning.reasoning, reasoningMs: reasoning.reasoningMs }
}

function mergeText(held: ChatMessage | undefined, next: ChatMessage): ChatMessage {
  if (!held) return next
  if (terminal(next)) return next
  if (rank(next) < rank(held)) {
    // A queued snapshot after streaming began, or anything after the final update.
    return terminal(held) || !next.text.startsWith(held.text) ? held : { ...held, text: next.text }
  }
  // Deltas may be ahead of the copy.
  const ahead = held.text.length > next.text.length && held.text.startsWith(next.text)
  return ahead ? { ...next, text: held.text } : next
}

/** By time, with what still waits last: a queued question gets a new time when its turn comes. */
const inOrder = (list: ChatMessage[]) =>
  list.sort((a, b) => Number(a.status === "queued") - Number(b.status === "queued") || a.createdAt - b.createdAt)

function upsert(list: readonly ChatMessage[], next: ChatMessage): ChatMessage[] {
  const at = list.findIndex((m) => m.id === next.id)
  const copy = list.slice()
  if (at >= 0) copy[at] = mergeMessage(copy[at], next)
  else copy.push(next)
  return inOrder(copy)
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

function scheduleFrame(fn: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(fn)
    return () => cancelAnimationFrame(id)
  }
  const id = setTimeout(fn, 16)
  return () => clearTimeout(id)
}

export class ChatStore {
  private threads = new Map<string, Thread>()
  private listeners = new Set<() => void>()
  private cancelFrame: (() => void) | null = null
  private sent = 0

  constructor(private readonly core: CoreClient) {}

  /** Listen to the core. Returns the unsubscribe function. */
  start(): () => void {
    const grow = (prId: string, path: string, id: string, add: (m: ChatMessage) => Partial<ChatMessage>) =>
      this.update(
        threadKey(prId, path),
        (t) => {
          const held = t.messages.find((m) => m.id === id)
          if (held && terminal(held)) return t
          const from: ChatMessage = held ?? { id, prId, path, role: "assistant", text: "", status: "streaming", createdAt: Date.now() }
          const next: ChatMessage = { ...from, status: "streaming", ...add(from) }
          const messages = held ? t.messages.map((m) => (m === held ? next : m)) : [...t.messages, next]
          return { ...t, messages, awaiting: null }
        },
        true,
      )
    const offDelta = this.core.on("chat.delta", ({ prId, path, messageId, delta }) =>
      grow(prId, path, messageId, (m) => ({ text: m.text + delta })),
    )
    const offReasoning = this.core.on("chat.reasoning", ({ prId, path, messageId, delta, reasoningMs }) =>
      grow(prId, path, messageId, (m) => ({ reasoning: (m.reasoning ?? "") + delta, reasoningMs })),
    )
    const offUpdated = this.core.on("chat.updated", ({ prId, message }) => {
      this.update(threadKey(prId, message.path), (t) => ({
        ...t,
        messages: upsert(t.messages, message),
        awaiting: message.role === "assistant" ? null : t.awaiting,
      }))
    })
    return () => {
      offDelta()
      offReasoning()
      offUpdated()
      this.cancelFrame?.()
      this.cancelFrame = null
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  get(prId: string, path: string): Thread {
    return this.threads.get(threadKey(prId, path)) ?? EMPTY_THREAD
  }

  async load(prId: string, path: string): Promise<void> {
    const key = threadKey(prId, path)
    this.update(key, (t) => ({ ...t, loadError: null }))
    try {
      const { messages } = await this.core.call("chat.list", { prId, path })
      this.update(key, (t) => {
        let merged = messages.map((m) =>
          mergeMessage(
            t.messages.find((h) => h.id === m.id),
            m,
          ),
        )
        for (const held of t.messages) if (!merged.some((m) => m.id === held.id)) merged = upsert(merged, held)
        return { ...t, messages: merged, loaded: true }
      })
    } catch (error) {
      this.update(key, (t) => ({ ...t, loadError: messageOf(error) }))
    }
  }

  /** False when the core did not accept the question; the caller then gives the text back. */
  async send(input: {
    prId: string
    path: string
    text: string
    chunkIndex?: number
    model?: ModelRef
    mayMove?: boolean
  }): Promise<boolean> {
    const key = threadKey(input.prId, input.path)
    const out: Outgoing = { id: `out-${++this.sent}`, text: input.text, chunkIndex: input.chunkIndex }
    this.update(key, (t) => ({ ...t, outbox: [...t.outbox, out], actionError: null }))
    const request = {
      prId: input.prId,
      path: input.path,
      text: input.text,
      ...(input.chunkIndex === undefined ? {} : { chunkIndex: input.chunkIndex }),
      ...(input.model ? { model: input.model } : {}),
      ...(input.mayMove ? { mayMove: true } : {}),
    }
    try {
      const { message } = await this.core.call("chat.send", request)
      this.update(key, (t) => {
        const messages = upsert(t.messages, message)
        const answered = messages.slice(messages.findIndex((m) => m.id === message.id) + 1).some((m) => m.role === "assistant")
        // A queued question waits behind a running answer, which already shows as running.
        const awaiting = answered ? null : message.status === "queued" ? t.awaiting : message.id
        return { ...t, messages, outbox: t.outbox.filter((o) => o !== out), awaiting }
      })
      return true
    } catch (error) {
      this.update(key, (t) => ({ ...t, outbox: t.outbox.filter((o) => o !== out), actionError: `Not sent: ${messageOf(error)}` }))
      return false
    }
  }

  /**
   * The core came back as a new process. It streams none of what was unfinished, so ask it what
   * became of each such message; one it no longer knows counts as stopped.
   */
  async restarted(prId: string, path: string): Promise<void> {
    const stale = new Map<string, Set<string>>()
    for (const [key, t] of this.threads) {
      const ids = t.messages.filter((m) => !terminal(m)).map((m) => m.id)
      if (ids.length || t.awaiting) stale.set(key, new Set(ids))
    }
    const open = threadKey(prId, path)
    if (!stale.has(open)) stale.set(open, new Set())
    await Promise.all(
      [...stale].map(async ([key, ids]) => {
        const [pr, file] = key.split("\u0000") as [string, string]
        this.update(key, (t) => ({ ...t, awaiting: null }))
        let found: ChatMessage[] | undefined
        try {
          found = (await this.core.call("chat.list", { prId: pr, path: file })).messages
        } catch (error) {
          this.update(key, (t) => ({ ...t, loadError: messageOf(error) }))
        }
        this.update(key, (t) => {
          let messages: ChatMessage[] = t.messages.map((m) => {
            if (!ids.has(m.id) || terminal(m)) return m
            const next = found?.find((f) => f.id === m.id)
            if (!next) return { ...m, status: "stopped" }
            // The stored copy may trail what was already shown.
            return terminal(next) && next.text.length < m.text.length && m.text.startsWith(next.text)
              ? { ...mergeMessage(m, next), text: m.text }
              : mergeMessage(m, next)
          })
          for (const next of found ?? []) if (!ids.has(next.id)) messages = upsert(messages, next)
          return { ...t, messages, loaded: t.loaded || found !== undefined, loadError: found ? null : t.loadError }
        })
      }),
    )
  }

  async stop(prId: string, path: string): Promise<void> {
    const key = threadKey(prId, path)
    this.update(key, (t) => ({ ...t, awaiting: null, actionError: null }))
    try {
      await this.core.call("chat.stop", { prId, path })
    } catch (error) {
      this.update(key, (t) => ({ ...t, actionError: `Could not stop: ${messageOf(error)}` }))
    }
  }

  private update(key: string, change: (thread: Thread) => Thread, batched = false) {
    const before = this.threads.get(key) ?? EMPTY_THREAD
    const after = change(before)
    if (after === before) return
    this.threads.set(key, after)
    if (!batched) return this.emit()
    // A fast stream renders at most once a frame.
    if (this.cancelFrame) return
    this.cancelFrame = scheduleFrame(() => {
      this.cancelFrame = null
      this.emit()
    })
  }

  private emit() {
    for (const listener of this.listeners) listener()
  }
}

export const isRunning = (t: Thread) => t.awaiting !== null || t.messages.some((m) => m.status === "streaming" || m.status === "queued")
