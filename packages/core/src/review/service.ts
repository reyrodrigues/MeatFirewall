import { createBriefs } from "./briefs.ts"
import { createChat } from "./chat.ts"
import type { ReviewDeps, ReviewService } from "./types.ts"
import { createWrapper } from "./untrusted.ts"

export function createReviewService(deps: ReviewDeps): ReviewService {
  const wrap = createWrapper()
  const briefs = createBriefs(deps, wrap)
  const chat = createChat(deps, wrap)
  return {
    briefs: { get: briefs.get, start: briefs.start, chunk: briefs.chunk },
    chat: { list: chat.list, send: chat.send, stop: chat.stop },
    cancel(prId) {
      briefs.cancel(prId)
      chat.cancel(prId)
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
