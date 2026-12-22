import { events, type EventName, type EventPayload } from "@meatfirewall/shared"
import type { EventBus, Logger } from "../ports.ts"

export type EventListener = (event: EventName, payload: unknown) => void

/** Flush a buffered answer early once it gets this long. */
const MAX_BUFFERED_CHARS = 16_000

/**
 * Validates every event and coalesces bursts of chat.delta. Buffered text is always flushed before
 * any other event, so nothing (in particular chat.updated) can overtake it.
 */
export class CoreEventBus implements EventBus {
  private listeners = new Set<EventListener>()
  private deltas = new Map<string, EventPayload<"chat.delta">>()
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
    if (event === "chat.delta") {
      const p = payload as Partial<EventPayload<"chat.delta">> | null | undefined
      if (!p || typeof p.prId !== "string" || typeof p.path !== "string" || typeof p.messageId !== "string" || typeof p.delta !== "string") {
        this.logger?.error("dropped an invalid event", { event })
        return
      }
      return this.buffer({ prId: p.prId, path: p.path, messageId: p.messageId, delta: p.delta })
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
    for (const delta of pending) {
      const parsed = events["chat.delta"].safeParse(delta)
      if (!parsed.success) {
        this.logger?.error("dropped an invalid event", { event: "chat.delta" })
        continue
      }
      this.deliver("chat.delta", parsed.data)
    }
  }

  private buffer(next: EventPayload<"chat.delta">): void {
    const key = `${next.prId}\0${next.messageId}`
    const held = this.deltas.get(key)
    const merged = held ? { ...held, delta: held.delta + next.delta } : next
    this.deltas.set(key, merged)
    if (merged.delta.length >= MAX_BUFFERED_CHARS || this.coalesceMs <= 0) this.flush()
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
