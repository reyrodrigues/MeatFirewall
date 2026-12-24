/** Builds the core from its packages. `main.ts` runs it; tests can run it in process. */
import { startCapture } from "./capture/index.ts"
import { createGitHub, createPRSearch } from "./github/index.ts"
import { createGitLab, createGitLabSearch } from "./gitlab/index.ts"
import { createHosts } from "./hosts/router.ts"
import { createSearches } from "./hosts/search.ts"
import { createLlm } from "./llm/index.ts"
import type { Clock, EventBus, Logger } from "./ports.ts"
import { createPublishService, createRemoteContext } from "./publish/index.ts"
import { createReviewRuntime } from "./review/index.ts"
import { createHandlers, errorInfo, type ReviewService } from "./server/index.ts"
import { createSessions, diffTools } from "./sessions/index.ts"
import { importLegacy, openStore } from "./store/index.ts"
import { createToolRunner, type ToolRunnerOptions } from "./tools/index.ts"

export interface CoreOptions {
  home: string
  /** Where the coding agents keep their settings. Hooks are installed and upgraded here. */
  userHome: string
  version: string
  clock: Clock
  events: EventBus
  logger: Logger
  shutdown(): void
  /** For tests. */
  tools?: Partial<ToolRunnerOptions>
}

export async function composeCore(o: CoreOptions) {
  const { home, clock, events, logger } = o
  const store = openStore({ home, clock, logger })
  try {
    // The plugin kept its JSON files in the same home. Reading them again changes nothing.
    const { skipped } = importLegacy({ legacyHome: home, store })
    if (skipped.length) logger.warn("some plugin data was not imported", { items: skipped.length })
  } catch (err) {
    logger.error("importing plugin data failed", errorInfo(err))
  }

  const tools = createToolRunner({ ...o.tools, overrides: () => store.getSettings().toolPaths })
  const gitlab = createGitLab({ tools, cache: store, clock })
  const github = createHosts({ github: createGitHub({ tools, cache: store, clock }), gitlab })
  const sessions = createSessions({ store, tools, clock, logger })
  const llm = createLlm({ getConnection: (id) => store.getConnection(id), tools, clock, logger })
  const base = { store, github, tools, sessions, diff: diffTools, llm, clock, logger, events }
  const remoteContext = createRemoteContext({ store, github, diff: diffTools, events })
  let awaitDiscovery: (prId: string) => Promise<void> = () => Promise.resolve()
  const review = createReviewRuntime({ ...base, remoteContext, discovery: (prId) => awaitDiscovery(prId) })
  const reviews: ReviewService = {
    ...review.service,
    async startBriefs(input) {
      // The author's context may already hold briefs, so look for it before paying for new ones.
      await remoteContext.importContext(input.prId).catch((err) => logger.warn("no review context imported", errorInfo(err)))
      return review.service.startBriefs(input)
    },
  }
  const capture = await startCapture({ home, userHome: o.userHome, store, events, logger, clock, tools })
  const core = createHandlers({
    ...base,
    remoteContext,
    reviews,
    prSearch: createSearches({
      github: createPRSearch({ tools, clock }),
      gitlab: (host) => createGitLabSearch({ tools, clock, host }),
      logins: () => gitlab.logins(),
    }),
    gitlabLogins: gitlab.logins,
    publish: createPublishService(base),
    capture: capture.service,
    version: o.version,
    home,
    shutdown: o.shutdown,
  })
  awaitDiscovery = core.awaitDiscovery
  return {
    ...core,
    store,
    async close() {
      await capture.stop()
      review.close()
      await review.idle()
      store.close()
    },
  }
}
