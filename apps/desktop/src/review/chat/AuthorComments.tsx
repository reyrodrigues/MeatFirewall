import type { PRView } from "@meatfirewall/shared"
import { Clamp } from "../../components/index.ts"

/** What a pull request's author left for this file and for the whole of it, above the chat about the file. */
export function AuthorComments({ context, path }: { context: PRView["remoteContext"] | undefined; path: string }) {
  const flag = context?.flags?.find((f) => f.path === path)
  if (!context || (!flag && !context.note)) return null
  return (
    <>
      {context.note && (
        <article className="mfc-msg mfc-bot">
          <div className="mfc-who">
            <b>@{context.author}</b>
            <span>on the whole pull request</span>
          </div>
          <Clamp what="note">
            <div className="mfc-bubble mfc-plain">{context.note}</div>
          </Clamp>
        </article>
      )}
      {flag && (
        <article className="mfc-msg mfc-bot mfc-flag">
          <div className="mfc-who">
            <b>@{context.author}</b>
            <span>flagged this file</span>
          </div>
          {flag.note && (
            <Clamp what="note">
              <div className="mfc-bubble mfc-plain">{flag.note}</div>
            </Clamp>
          )}
        </article>
      )}
    </>
  )
}
