/** comments.*: what the person writes on single lines. Kept in the database; publish/ sends it. */
import { AppError, type LineComment } from "@meatfirewall/shared"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"

export function createCommentHandlers({ store, clock, events }: Pick<ServerDeps, "store" | "clock" | "events">): Pick<Handlers, Extract<keyof Handlers, `comments.${string}`>> {
  const posted = () => new AppError("conflict", "This comment is already posted. Change it on the pull request itself.")
  const requirePR = (prId: string) => {
    if (!store.getPR(prId)) throw new AppError("not_found", "That pull request is no longer in MeatFirewall.")
  }
  return {
    "comments.list": ({ prId }) => ({ comments: store.listLineComments(prId) }),
    "comments.save": ({ prId, path, id, side, line, quote, body }) => {
      requirePR(prId)
      const text = body.trim()
      if (!text) throw new AppError("invalid_input", "Write something first.")
      const old = id === undefined ? undefined : store.listLineComments(prId).find((c) => c.id === id)
      if (id !== undefined && !old) throw new AppError("not_found", "That comment was deleted.")
      if (old?.sentAt) throw posted()
      const now = clock.now()
      const comment: LineComment = old ? { ...old, body: text, updatedAt: now } : { id: crypto.randomUUID(), prId, path, side, line, quote, body: text, createdAt: now, updatedAt: now }
      store.putLineComment(comment)
      events.emit("comments.changed", { prId })
      return { comment }
    },
    "comments.delete": ({ prId, id }) => {
      if (store.listLineComments(prId).find((c) => c.id === id)?.sentAt) throw posted()
      store.deleteLineComment(prId, id)
      events.emit("comments.changed", { prId })
      return { ok: true }
    },
  }
}
