/** A small scripted CoreClient for this package's tests and harness. WP 0B-ui's mock core can replace it. */
import type { ChatMessage, CoreClient, EventName, EventPayload, Input, Method, Output } from "@meatfirewall/shared"
import { RUNNING, type CoreStatus } from "../../../bridge/status.ts"

export class ScriptedCore implements CoreClient {
  readonly calls: { method: Method; input: unknown }[] = []
  readonly history: ChatMessage[] = []
  /** Errors for the next calls of a method. */
  failures: Partial<Record<Method, string>> = {}
  /** While set, chat.send does not resolve until it is released. */
  holdSends = false
  private held: (() => void)[] = []
  private listeners = new Map<EventName, Set<(payload: never) => void>>()
  private count = 0
  private clock = Date.now()
  private timers = new Set<ReturnType<typeof setInterval>>()

  async call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
    this.calls.push({ method, input })
    if (method === "chat.send" && this.holdSends) await new Promise<void>((release) => this.held.push(release))
    const failure = this.failures[method]
    if (failure !== undefined) {
      delete this.failures[method]
      throw new Error(failure)
    }
    if (method === "chat.list") {
      const { prId, path } = input as Input<"chat.list">
      return { messages: this.history.filter((m) => m.prId === prId && m.path === path).map((m) => ({ ...m })) } as Output<M>
    }
    if (method === "chat.send") {
      const { prId, path, text, chunkIndex } = input as Input<"chat.send">
      const busy = this.history.some((m) => m.prId === prId && m.status === "streaming")
      const message = this.add({ prId, path, chunkIndex, role: "user", text, status: busy ? "queued" : "done" })
      return { message: { ...message } } as Output<M>
    }
    if (method === "chat.stop") {
      this.stopStreams()
      for (const m of this.history.filter((m) => m.status === "streaming")) this.finish(m.id, "stopped")
      return { ok: true } as Output<M>
    }
    throw new Error(`ScriptedCore does not implement ${method}`)
  }

  on<E extends EventName>(event: E, cb: (payload: EventPayload<E>) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    this.listeners.set(event, set)
    set.add(cb as (payload: never) => void)
    return () => void set.delete(cb as (payload: never) => void)
  }

  async setConnectionKey() {}

  // The supervisor's side, as src/bridge/status.ts describes it.
  private status: CoreStatus = RUNNING
  private watchers = new Set<(status: CoreStatus) => void>()
  peekStatus = () => this.status
  watchStatus = (cb: (status: CoreStatus) => void) => {
    this.watchers.add(cb)
    cb(this.status)
    return () => void this.watchers.delete(cb)
  }
  async restartCore() {}
  async openLogs() {}
  setState(state: CoreStatus["state"]) {
    // A core that died streams nothing more.
    if (state !== "running") this.stopStreams()
    this.status = { ...RUNNING, state }
    for (const cb of this.watchers) cb(this.status)
  }

  emit<E extends EventName>(event: E, payload: EventPayload<E>) {
    for (const cb of this.listeners.get(event) ?? []) (cb as (p: EventPayload<E>) => void)(payload)
  }

  release() {
    this.held.splice(0).forEach((r) => r())
  }

  add(message: Pick<ChatMessage, "prId" | "path" | "role" | "text" | "status"> & Partial<ChatMessage>): ChatMessage {
    const full: ChatMessage = { id: `m${++this.count}`, createdAt: Math.max(++this.clock, Date.now()), ...message }
    this.history.push(full)
    return full
  }

  private find(id: string) {
    const found = this.history.find((m) => m.id === id)
    if (!found) throw new Error(`no message ${id}`)
    return found
  }

  /** Begin an answer. Returns its id. */
  answer(prId: string, path: string, extra: Partial<ChatMessage> = {}): string {
    const message = this.add({ prId, path, role: "assistant", text: "", status: "streaming", ...extra })
    this.emit("chat.updated", { prId, message: { ...message } })
    return message.id
  }

  delta(id: string, delta: string) {
    const m = this.find(id)
    m.text += delta
    this.emit("chat.delta", { prId: m.prId, path: m.path, messageId: id, delta })
  }

  finish(id: string, status: ChatMessage["status"] = "done", extra: Partial<ChatMessage> = {}) {
    const m = this.find(id)
    Object.assign(m, extra, { status })
    this.emit("chat.updated", { prId: m.prId, message: { ...m } })
  }

  /** Stream `count` pieces, one every `everyMs`. */
  stream(id: string, piece: string, count: number, everyMs: number, onDone?: () => void) {
    let left = count
    const timer = setInterval(() => {
      this.delta(id, piece)
      if (--left > 0) return
      clearInterval(timer)
      this.timers.delete(timer)
      this.finish(id)
      onDone?.()
    }, everyMs)
    this.timers.add(timer)
  }

  stopStreams() {
    this.timers.forEach(clearInterval)
    this.timers.clear()
  }
}
