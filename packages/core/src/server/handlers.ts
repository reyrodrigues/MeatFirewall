import { createConfigHandlers } from "./config.ts"
import { createDataHandlers } from "./data.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers, HostHandlers } from "./dispatch.ts"
import { createPrHandlers } from "./prs.ts"

export type { ServerDeps } from "./deps.ts"

export interface CoreHandlers {
  handlers: Handlers
  hostHandlers: HostHandlers
  /** Waits for background work (session discovery, late detail fetches). */
  idle(): Promise<void>
}

export function createHandlers(deps: ServerDeps): CoreHandlers {
  const { reviews, publish, capture } = deps
  const prs = createPrHandlers(deps)
  const config = createConfigHandlers(deps)

  const handlers: Handlers = {
    ...prs.handlers,
    ...config.handlers,
    "core.hello": () => ({ version: deps.version, home: deps.home }),

    "briefs.get": ({ prId }) => reviews.getBriefs(prId),
    "briefs.start": (input) => reviews.startBriefs(input),
    "briefs.chunk": (input) => reviews.chunkBrief(input),
    "chat.list": (input) => reviews.listMessages(input),
    "chat.send": (input) => reviews.send(input),
    "chat.stop": async (input) => {
      await reviews.stop(input)
      return { ok: true }
    },

    ...createDataHandlers(deps),
    "submit.plan": (input) => publish.plan(input),
    "submit.review": async (input) => {
      await publish.submitReview(input)
      return { ok: true }
    },
    "submit.contextPreview": (input) => publish.contextPreview(input),
    "submit.context": (input) => publish.publishContext(input),
    "submit.resolveContext": (input) => publish.resolveContext(input),

    "agents.status": async () => ({ agents: await capture.status() }),
    "agents.install": async ({ agent }) => ({ status: await capture.install(agent) }),
    "agents.uninstall": async ({ agent }) => ({ status: await capture.uninstall(agent) }),
    "agents.testCapture": () => capture.testCapture(),
  }

  const hostHandlers: HostHandlers = {
    ...config.hostHandlers,
    "host.shutdown": () => {
      // Not awaited: the server waits for this request before closing.
      queueMicrotask(() => deps.shutdown())
      return { ok: true }
    },
  }

  return { handlers, hostHandlers, idle: prs.idle }
}
