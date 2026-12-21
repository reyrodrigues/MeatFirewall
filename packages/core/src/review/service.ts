import type { ReviewService } from "../server/services.ts"
import { createBriefs } from "./briefs.ts"
import { createChat } from "./chat.ts"
import type { ReviewDeps, ReviewRuntime } from "./types.ts"
import { createWrapper } from "./untrusted.ts"

/** The service plus what only the process owner needs: shutdown and waiting for quiet. */
export function createReviewRuntime(deps: ReviewDeps): ReviewRuntime {
  const wrap = createWrapper()
  const briefs = createBriefs(deps, wrap)
  const chat = createChat(deps, wrap)
  return {
    service: {
      getBriefs: briefs.get,
      startBriefs: briefs.start,
      chunkBrief: briefs.chunk,
      listMessages: chat.list,
      send: chat.send,
      async stop(input) {
        chat.stop(input)
      },
      async forget(prId) {
        briefs.cancel(prId)
        chat.forget(prId)
      },
    },
    close() {
      briefs.close()
      chat.close()
    },
    async idle() {
      await Promise.all([briefs.idle(), chat.idle()])
    },
  }
}

export const createReviewService = (deps: ReviewDeps): ReviewService => createReviewRuntime(deps).service
