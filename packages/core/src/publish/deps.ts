import type { Clock, DiffTools, EventBus, GitHub, Logger, Sessions, PublishLog, Store } from "../ports.ts"
import type { Machine } from "./scrub.ts"

export interface PublishDeps {
  store: Store & PublishLog
  github: GitHub
  sessions: Sessions
  diff: Pick<DiffTools, "fileDiff" | "diffHash" | "chunkDiff">
  clock: Clock
  logger?: Logger
  events?: EventBus
  /** For tests; defaults to this machine's home folder and account name. */
  machine?: Machine
}

export type RemoteContextDeps = Pick<PublishDeps, "store" | "github" | "diff" | "events">
