import type { lowTouchReason } from "../server/lowtouch.ts"
import type { ReviewService } from "../server/services.ts"
import type { Clock, DiffTools, EventBus, GitHub, Llm, Logger, RemoteContextReader, Sessions, Store, ToolRunner } from "../ports.ts"
import type { Sleep } from "./llm-call.ts"

export interface ReviewDeps {
  store: Store
  github: GitHub
  sessions: Sessions
  llm: Llm
  diff: DiffTools
  tools: ToolRunner
  remoteContext: RemoteContextReader
  /** Defaults to the server's rules, which the file list uses too. */
  lowTouchReason?: typeof lowTouchReason
  events: EventBus
  clock: Clock
  logger: Logger
  /** For tests: backoff waits. */
  sleep?: Sleep
  /** Resolves once session discovery for the PR has run, starting it if it never did. */
  discovery?: (prId: string) => Promise<void>
  /** How long briefs wait for it. */
  discoveryTimeoutMs?: number
  /** How long a model stream may stay silent. */
  idleTimeoutMs?: number
  /** How long a model stream may carry nothing but keep-alives. */
  quietTimeoutMs?: number
}

export interface ReviewRuntime {
  service: ReviewService
  /** Stop everything and give open chat messages a final status. For shutdown. */
  close(): void
  /** Resolves when no brief or chat work is running. */
  idle(): Promise<void>
}
