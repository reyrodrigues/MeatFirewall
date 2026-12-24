/** comments.*: what the person writes on single lines. Kept in the database; publish/ sends it. */
import { AppError, type LineComment } from "@meatfirewall/shared"
import { readable, readVerdicts, unjudged, withVerdicts } from "../review/judge.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"

export function createCommentHandlers({
  store,
  clock,
  events,
  github,
  reviews,
}: Pick<ServerDeps, "store" | "clock" | "events" | "github" | "reviews">): Pick<Handlers, Extract<keyof Handlers, `comments.${string}`>> {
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
      const threads = readable(data)
      const known = readVerdicts(store, prId)
      return { threads: withVerdicts(threads, known), stale, unjudged: unjudged(threads, known).length > 0 }
    },
    "comments.judge": async (input) => {
      await reviews.judgeComments(input)
      return { ok: true }
    },
    "comments.save": ({ prId, path, id, side, line, startLine, quote, body }) => {
      requirePR(prId)
      const text = body.trim()
      if (!text) throw new AppError("invalid_input", "Write something first.")
      if (startLine !== undefined && startLine >= line)
        throw new AppError("invalid_input", "A comment on several lines needs the first one before the last.")
      const old = id === undefined ? undefined : store.listLineComments(prId).find((c) => c.id === id)
      if (id !== undefined && !old) throw new AppError("not_found", "That comment was deleted.")
      if (old?.sentAt) throw posted()
      const now = clock.now()
      const comment: LineComment = old
        ? { ...old, body: text, updatedAt: now }
        : {
            id: crypto.randomUUID(),
            prId,
            path,
            side,
            line,
            ...(startLine === undefined ? {} : { startLine }),
            quote,
            body: text,
            createdAt: now,
            updatedAt: now,
          }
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
