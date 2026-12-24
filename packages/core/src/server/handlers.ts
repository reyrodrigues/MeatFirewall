import { AppError } from "@meatfirewall/shared"
import { createCommentHandlers } from "./comments.ts"
import { createConfigHandlers } from "./config.ts"
import { createDataHandlers } from "./data.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers, HostHandlers } from "./dispatch.ts"
import { createPeerHandlers } from "./peers.ts"
import { createPrHandlers } from "./prs.ts"

export type { ServerDeps } from "./deps.ts"

export interface CoreHandlers {
  handlers: Handlers
  hostHandlers: HostHandlers
  /** Resolves once session discovery for the PR has run. */
  awaitDiscovery(prId: string): Promise<void>
  /** Waits for background work (session discovery, late detail fetches). */
  idle(): Promise<void>
}

export function createHandlers(deps: ServerDeps): CoreHandlers {
  const { reviews, publish, capture } = deps
  const prs = createPrHandlers(deps)
  const config = createConfigHandlers(deps)

  const publishing = async <T>(prId: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (err) {
      if (err instanceof AppError && err.code === "head_moved") prs.refreshInBackground(prId)
      throw err
    }
  }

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

    ...createCommentHandlers(deps),
    ...createDataHandlers(deps),
    ...createPeerHandlers(deps),
    "submit.plan": (input) => publishing(input.prId, () => publish.plan(input)),
    "submit.review": async (input) => {
      const sent = await publishing(input.prId, () => publish.submitReview(input))
      return { ok: true, ...sent }
    },
    "submit.contextPreview": (input) => publishing(input.prId, () => publish.contextPreview(input)),
    "submit.context": (input) => publishing(input.prId, () => publish.publishContext(input)),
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

  return { handlers, hostHandlers, awaitDiscovery: prs.awaitDiscovery, idle: prs.idle }
}
