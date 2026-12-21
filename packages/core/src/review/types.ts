import type { Input, Output, PRFile } from "@meatfirewall/shared"
import type { Clock, DiffTools, EventBus, GitHub, Llm, Logger, RemoteContextReader, Sessions, Store, ToolRunner } from "../ports.ts"
import type { Sleep } from "./llm-call.ts"

export type LowTouchClassifier = (file: PRFile) => { lowTouch: boolean; reason?: string }

export interface ReviewDeps {
  store: Store
  github: GitHub
  sessions: Sessions
  llm: Llm
  diffTools: DiffTools
  runner: ToolRunner
  remote: RemoteContextReader
  lowTouch: LowTouchClassifier
  events: EventBus
  clock: Clock
  logger: Logger
  /** For tests: backoff waits. */
  sleep?: Sleep
  /** How long a model stream may stay silent. */
  idleTimeoutMs?: number
}

/** The briefs.* and chat.* RPC methods. */
export interface ReviewService {
  briefs: {
    get(input: Input<"briefs.get">): Promise<Output<"briefs.get">>
    start(input: Input<"briefs.start">): Promise<Output<"briefs.start">>
    chunk(input: Input<"briefs.chunk">): Promise<Output<"briefs.chunk">>
  }
  chat: {
    list(input: Input<"chat.list">): Promise<Output<"chat.list">>
    send(input: Input<"chat.send">): Promise<Output<"chat.send">>
    stop(input: Input<"chat.stop">): Promise<Output<"chat.stop">>
  }
  /** Stop all work for one PR. Call before removing it. */
  cancel(prId: string): void
  /** Stop everything and give open chat messages a final status. Call on shutdown. */
  close(): void
  /** Resolves when no brief or chat work is running. */
  idle(): Promise<void>
}
