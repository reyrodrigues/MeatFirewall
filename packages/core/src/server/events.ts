import { events, type EventName, type EventPayload } from "@meatfirewall/shared"
import type { EventBus, Logger } from "../ports.ts"

export type EventListener = (event: EventName, payload: unknown) => void

type Streamed = "chat.delta" | "chat.reasoning"
type Piece = { [E in Streamed]: { event: E; payload: EventPayload<E> } }[Streamed]

/** Flush a buffered answer early once it gets this long. */
const MAX_BUFFERED_CHARS = 16_000

/**
 * Validates every event and coalesces bursts of an answer and its reasoning. Buffered text is always flushed before
 * any other event, so nothing (in particular chat.updated) can overtake it.
 */
export class CoreEventBus implements EventBus {
  private listeners = new Set<EventListener>()
  private deltas = new Map<string, Piece>()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private logger?: Logger,
    private coalesceMs = 30,
  ) {}

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  emit<E extends EventName>(event: E, payload: EventPayload<E>): void {
    if (event === "chat.delta" || event === "chat.reasoning") {
      const p = payload as Partial<EventPayload<"chat.reasoning">> | null | undefined
      if (
        !p ||
        typeof p.prId !== "string" ||
        typeof p.path !== "string" ||
        typeof p.messageId !== "string" ||
        typeof p.delta !== "string"
      ) {
        this.logger?.error("dropped an invalid event", { event })
        return
      }
      const piece = { prId: p.prId, path: p.path, messageId: p.messageId, delta: p.delta }
      return this.buffer(
        event === "chat.delta"
          ? { event, payload: piece }
          : { event: "chat.reasoning", payload: { ...piece, reasoningMs: p.reasoningMs ?? 0 } },
      )
    }
    const parsed = events[event]?.safeParse(payload)
    if (!parsed?.success) {
      this.logger?.error("dropped an invalid event", { event })
      return
    }
    this.flush()
    this.deliver(event, parsed.data)
  }

  /** Send buffered deltas now, validating each coalesced batch once. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const pending = [...this.deltas.values()]
    this.deltas.clear()
    for (const { event, payload } of pending) {
      const parsed = events[event].safeParse(payload)
      if (!parsed.success) {
        this.logger?.error("dropped an invalid event", { event })
        continue
      }
      this.deliver(event, parsed.data)
    }
  }

  private buffer(next: Piece): void {
    const key = `${next.event}\0${next.payload.prId}\0${next.payload.messageId}`
    const held = this.deltas.get(key)
    const delta = (held?.payload.delta ?? "") + next.payload.delta
    this.deltas.set(key, { event: next.event, payload: { ...next.payload, delta } } as Piece)
    if (delta.length >= MAX_BUFFERED_CHARS || this.coalesceMs <= 0) this.flush()
    else this.timer ??= setTimeout(() => this.flush(), this.coalesceMs)
  }

  private deliver(event: EventName, payload: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(event, payload)
      } catch {
        this.logger?.error("an event listener failed", { event })
      }
    }
  }
}
