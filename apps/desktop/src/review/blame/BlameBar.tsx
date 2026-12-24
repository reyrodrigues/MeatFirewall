/** The foot of the diff: who last changed the selected lines, in which commit. */
import type { BlameRange, FileRow } from "@meatfirewall/shared"
import { useSyncExternalStore } from "react"
import { useQuery } from "../../bridge/index.tsx"
import { Popover } from "../../components/index.ts"
import type { LineSelection } from "../diff/index.ts"
import { age, commitsOf, nameLines } from "./blame.ts"
import "./blame.css"

function Commit({ commit, onOpen }: { commit: BlameRange; onOpen(url: string): void }) {
  const when = new Date(commit.at)
  return (
    <button
      type="button"
      className="mf-blame__commit"
      title={`${commit.title}\n${commit.author}, ${when.toLocaleString()}\nOpen the commit`}
      onClick={() => onOpen(commit.url)}
    >
      <span className="mf-blame__author">{commit.author}</span>
      <span className="mf-blame__title">{commit.title}</span>
      <time dateTime={when.toISOString()}>{age(commit.at)}</time>
      <code>{commit.sha.slice(0, 7)}</code>
    </button>
  )
}

export function BlameBar({
  prId,
  headSha,
  file,
  selection,
  letters,
  onOpen,
}: {
  prId: string
  headSha: string | undefined
  file: FileRow
  selection: LineSelection
  /** The keys without ⌘ are on. */
  letters: boolean
  onOpen(url: string): void
}) {
  const lines = useSyncExternalStore(selection.subscribe, selection.get)
  const has = (side: "old" | "new") => Boolean(headSha) && lines.some((l) => l.side === side)
  const ask = { prId, path: file.path, headSha: headSha ?? "" }
  const now = useQuery("files.blame", { ...ask, side: "new" }, { enabled: has("new") })
  const old = useQuery("files.blame", { ...ask, side: "old" }, { enabled: has("old") })
  const asked = [...(has("new") ? [now] : []), ...(has("old") ? [old] : [])]
  const failed = asked.find((q) => q.error)
  const waiting = asked.some((q) => !q.data && !q.error)
  const [latest, ...others] = waiting || failed ? [] : commitsOf(lines, { new: now.data?.ranges, old: old.data?.ranges })

  return (
    <footer className="mf-blame" aria-label="Blame">
      {!lines.length ? (
        <span className="mf-blame__hint">
          {letters ? "Click a line, or move with j and k, to see who last changed it" : "Click a line to see who last changed it"}
        </span>
      ) : (
        <>
          <span className="mf-blame__lines">{nameLines(lines)}</span>
          {failed ? (
            <>
              <span className="mf-blame__hint" role="alert" title={failed.error!.message}>
                Blame could not be loaded: {failed.error!.message}
              </span>
              <button type="button" className="mf-blame__more" onClick={() => asked.forEach((q) => q.error && void q.refetch())}>
                Try again
              </button>
            </>
          ) : waiting ? (
            <span className="mf-blame__hint">{headSha ? "Looking up who changed it…" : "Waiting for the pull request…"}</span>
          ) : !latest ? (
            <span className="mf-blame__hint">No blame for this — mystery meat.</span>
          ) : (
            <>
              <Commit commit={latest} onOpen={onOpen} />
              {others.length > 0 && (
                <Popover
                  placement="top"
                  align="end"
                  aria-label="Commits that changed these lines"
                  panelClassName="mf-blame__list"
                  trigger={({ toggle, open: _open, ...aria }) => (
                    <button type="button" className="mf-blame__more" onClick={toggle} {...aria}>
                      +{others.length} more
                    </button>
                  )}
                >
                  {[latest, ...others].map((c) => (
                    <Commit key={c.sha} commit={c} onOpen={onOpen} />
                  ))}
                </Popover>
              )}
            </>
          )}
        </>
      )}
    </footer>
  )
}
