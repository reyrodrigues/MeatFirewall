/** comments.*: what the person writes on single lines. Kept in the database; publish/ sends it. */
import { AppError, type LineComment } from "@meatfirewall/shared"
import { MARKER } from "../publish/format.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"

export function createCommentHandlers({ store, clock, events, github }: Pick<ServerDeps, "store" | "clock" | "events" | "github">): Pick<Handlers, Extract<keyof Handlers, `comments.${string}`>> {
  const posted = () => new AppError("conflict", "This comment is already posted. Change it on the pull request itself.")
  const requirePR = (prId: string) => {
    const pr = store.getPR(prId)
    if (!pr) throw new AppError("not_found", "That pull request is no longer in MeatFirewall.")
    return pr
  }
  return {
    "comments.list": ({ prId }) => ({ comments: store.listLineComments(prId) }),
    "comments.imported": async ({ prId }) => {
      const { data, stale } = await github.threads(requirePR(prId))
      const threads = data.flatMap((t) => {
        // The context MeatFirewall uploads is shown in its own places.
        const comments = t.comments.filter((c) => c.body.trim() && !c.body.trimStart().startsWith(MARKER))
        return comments.length ? [{ ...t, comments }] : []
      })
      return { threads, stale }
    },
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
