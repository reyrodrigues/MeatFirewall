import { useRef, useState } from "react"
import { toAppError, type AppError, type Output } from "@meatfirewall/shared"
import { useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { Button, ErrorBanner } from "../components/index.ts"
import { formatRelativeTime } from "./useSettings.ts"

type Repo = Output<"peers.list">["repos"][number]
/** One on GitLab with its host, since both hosts may have the same name. */
const nameOf = (r: Repo) => `${r.host ? `${r.host}/` : ""}${r.owner}/${r.repo}`
const SHOWN_PEOPLE = 4

function about(r: Repo): string {
  if (r.reading !== undefined)
    return `Reading from ${r.host ? "GitLab" : "GitHub"}${r.reading ? `: ${r.reading.toLocaleString()} comments so far…` : "…"}`
  if (r.at === null) return "Not imported"
  if (!r.comments) return `No comments by colleagues, checked ${formatRelativeTime(r.at)}`
  const more = r.people.length - SHOWN_PEOPLE
  const people = `${r.people
    .slice(0, SHOWN_PEOPLE)
    .map((p) => `@${p}`)
    .join(", ")}${more > 0 ? ` and ${more} more` : ""}`
  return `${r.comments.toLocaleString()} ${r.comments === 1 ? "comment" : "comments"} by ${people}, imported ${formatRelativeTime(r.at)}`
}

/** The review comments of colleagues, by repository: read on request, and forgotten on request. */
export function PeerReviews() {
  const core = useCore()
  const query = useQuery("peers.list", {})
  /** Clicked, and the core has not answered yet. The row says so at once. */
  const [starting, setStarting] = useState<ReadonlySet<string>>(new Set())
  useEvent("peers.changed", () => void query.refetch())
  // Those that ended while the person was looking.
  const wasReading = useRef(new Set<string>())
  const done = useRef(new Set<string>())
  for (const r of query.data?.repos ?? []) {
    const name = nameOf(r)
    if (starting.has(name)) continue
    if (r.reading !== undefined) {
      wasReading.current.add(name)
      done.current.delete(name)
    } else if (wasReading.current.delete(name) && r.failed === undefined) done.current.add(name)
  }
  const [error, setError] = useState<AppError | null>(null)

  const run = async (method: "peers.import" | "peers.delete", r: Repo) => {
    setError(null)
    const name = nameOf(r)
    const mark = (on: boolean) =>
      setStarting((was) => {
        const next = new Set(was)
        if (on) next.add(name)
        else next.delete(name)
        return next
      })
    done.current.delete(name)
    if (method === "peers.import") {
      wasReading.current.add(name)
      mark(true)
    }
    try {
      await core.call(method, { owner: r.owner, repo: r.repo, host: r.host })
      await query.refetch()
    } catch (err) {
      wasReading.current.delete(name)
      setError(toAppError(err))
    } finally {
      mark(false)
    }
  }

  const repos = (query.data?.repos ?? []).map((r) =>
    starting.has(nameOf(r)) && r.reading === undefined ? { ...r, reading: 0, failed: undefined } : r,
  )
  const failed = error ?? query.error
  return (
    <div className="block">
      <div className="block-head">
        <h3>Colleagues' reviews</h3>
      </div>
      <p className="mf-field-row__help">
        Import what your colleagues said on earlier pull requests, and new briefs tag what they might say to yours. It looks through the
        latest 1,000 line comments of a repository and keeps those by people on this computer. Those that fit a file go to your reviewer
        model with it. Nothing about it is published.
      </p>
      {failed && (
        <ErrorBanner
          title="Colleagues' reviews"
          message={failed.message}
          code={failed.code}
          onRetry={error ? undefined : () => void query.refetch()}
        />
      )}
      {query.data && repos.length === 0 && <p className="mf-field-row__help">Repositories show up here once you add a pull request.</p>}
      {repos.length > 0 && (
        <ul className="settings-pattern-list" aria-label="Repositories">
          {repos.map((r) => (
            <li key={nameOf(r)} className="settings-pattern-item">
              <div className="settings-peer">
                <code>{nameOf(r)}</code>
                <span role="status" data-state={r.reading !== undefined ? "reading" : done.current.has(nameOf(r)) ? "done" : undefined}>
                  {about(r)}
                </span>
                {r.failed !== undefined && (
                  <span role="alert" data-state="failed">
                    Could not import: {r.failed}
                  </span>
                )}
              </div>
              <Button
                variant="secondary"
                size="sm"
                loading={r.reading !== undefined}
                aria-label={`${r.at === null ? "Import" : "Update"} reviews of ${nameOf(r)}`}
                onClick={() => void run("peers.import", r)}
              >
                {r.reading !== undefined ? "Importing" : r.failed !== undefined ? "Try again" : r.at === null ? "Import" : "Update"}
              </Button>
              {r.at !== null && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={r.reading !== undefined}
                  aria-label={`Delete reviews of ${nameOf(r)}`}
                  onClick={() => void run("peers.delete", r)}
                >
                  Delete
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
