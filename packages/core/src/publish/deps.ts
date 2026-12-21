import type { PRFile } from "@meatfirewall/shared"
import type { Clock, DiffTools, EventBus, GitHub, Logger, Sessions, Store } from "../ports.ts"
import type { Machine } from "./scrub.ts"

export interface PublishDeps {
  store: Store
  github: GitHub
  sessions: Sessions
  diff: Pick<DiffTools, "fileDiff" | "diffHash" | "chunkDiff">
  clock: Clock
  logger?: Logger
  events?: EventBus
  /** The same low-touch rule the file list uses, so both agree on which files need a verdict. */
  lowTouch?: (file: PRFile, diff: string | undefined) => string | undefined
  /** For tests; defaults to this machine's home folder and account name. */
  machine?: Machine
}

export type RemoteContextDeps = Pick<PublishDeps, "store" | "github" | "diff">
