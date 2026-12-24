import type {
  Clock,
  DiffTools,
  EventBus,
  GitHub,
  Llm,
  Logger,
  RemoteContextReader,
  Sessions,
  DataStore,
  PublishLog,
  PRSearch,
  Store,
  ToolRunner,
} from "../ports.ts"
import type { GitLabLogin } from "../gitlab/index.ts"
import type { CaptureService, PublishService, ReviewService } from "./services.ts"

export interface ServerDeps {
  store: Store & DataStore & PublishLog
  github: GitHub
  prSearch: PRSearch
  /** Every GitLab that glab knows, and who is signed in there. */
  gitlabLogins?(opts?: { force?: boolean }): Promise<GitLabLogin[]>
  tools: ToolRunner
  sessions: Sessions
  diff: DiffTools
  llm: Llm
  remoteContext: RemoteContextReader
  reviews: ReviewService
  publish: PublishService
  capture: CaptureService
  clock: Clock
  logger: Logger
  events: EventBus
  /** For core.hello. */
  version: string
  home: string
  /** Stops the process after the response to host.shutdown has gone out. */
  shutdown(): void
  /** How long prs.list waits for a PR's details before answering without them. */
  listBudgetMs?: number
}
