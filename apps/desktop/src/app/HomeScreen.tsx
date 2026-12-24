/** Every pull request at a glance, and, until it is dismissed, how a review works. Opened with the logo. */
import type { PRSummary } from "@meatfirewall/shared"
import { useState, type FormEvent, type RefObject } from "react"
import { Button, DiffStats, Input, Kbd, NoticeBanner } from "../components/index.ts"

export interface HomeScreenProps {
  prs: readonly PRSummary[]
  /** Not seen before: explains the review first. */
  introduce: boolean
  onIntroduced(): void
  /** Undefined while the settings load. */
  hasModel: boolean | undefined
  letters: boolean
  autopilot: boolean
  onChooseModel(): void
  onOpenPr(prId: string): void
  onAddPr(url: string): Promise<void>
  onRemovePr(prId: string): void
  linkRef: RefObject<HTMLInputElement | null>
}

const GROUPS = [
  ["Assigned to you", "assigned"],
  ["Opened by you", "author"],
  ["Others", null],
] as const
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

function progress(pr: PRSummary): string {
  if (pr.sentAt) return pr.role === "author" ? "Context uploaded" : "Review sent"
  if (pr.decided)
    return pr.files ? `${Math.min(pr.decided, pr.files)} of ${plural(pr.files, "file")} decided` : `${plural(pr.decided, "file")} decided`
  return "Not started"
}

function HowItWorks({ letters, autopilot, onClose }: { letters: boolean; autopilot: boolean; onClose(): void }) {
  return (
    <section className="app-how" aria-label="How a review works">
      <h2>How a review works</h2>
      <ol>
        <li>
          <b>Start with a pull request of your own.</b> A model reads the diff and your agent's sessions, and writes a brief of each file:
          why it changed and what to check.
        </li>
        <li>
          <b>Go through the files.</b> <span className="app-how__concern">Yellow</span> is a concern to check.{" "}
          <span className="app-how__step">Blue</span> only shows which step of the change you are reading.{" "}
          {autopilot && (
            <>
              Autopilot takes you through the steps and files
              {letters && (
                <>
                  : press <Kbd keys={["Space"]} />
                </>
              )}
              .
            </>
          )}
        </li>
        <li>
          <b>Decide on every file.</b> “Looks good” or “Flag” on your own, “Approve” or “Request changes” on a colleague's.
        </li>
        <li>
          <b>Upload the context.</b> It puts one collapsed comment on GitHub, so whoever reviews next sees why the agent did what it did.
          Nothing goes to GitHub before that.
        </li>
      </ol>
      <Button size="sm" onClick={onClose}>
        Got it
      </Button>
    </section>
  )
}

export function HomeScreen({
  prs,
  introduce,
  onIntroduced,
  hasModel,
  letters,
  autopilot,
  onChooseModel,
  onOpenPr,
  onAddPr,
  onRemovePr,
  linkRef,
}: HomeScreenProps) {
  const [explain, setExplain] = useState(false)
  const [url, setUrl] = useState("")
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string>()
  const shown = introduce || explain

  const add = async (e: FormEvent) => {
    e.preventDefault()
    if (!url.trim()) return setError("Paste a pull request link.")
    setAdding(true)
    setError(undefined)
    try {
      await onAddPr(url.trim())
      setUrl("")
    } catch (err) {
      setError(err instanceof Error ? err.message : "It could not be opened. Check the link and try again.")
    } finally {
      setAdding(false)
    }
  }

  return (
    <main className="app-home" aria-label="Your pull requests">
      <div className="app-home__page">
        <header>
          <h1>Your pull requests</h1>
          {!shown && (
            <Button size="sm" variant="ghost" onClick={() => setExplain(true)}>
              How a review works
            </Button>
          )}
        </header>

        {shown && <HowItWorks letters={letters} autopilot={autopilot} onClose={() => (setExplain(false), onIntroduced())} />}

        {hasModel === false && (
          <NoticeBanner
            variant="info"
            title="No reviewer model"
            action={
              <Button size="sm" onClick={onChooseModel}>
                Choose a model
              </Button>
            }
          >
            Briefs and chat need one. You can review without.
          </NoticeBanner>
        )}

        {GROUPS.map(([heading, role]) => {
          const group = prs.filter((p) => p.role === role)
          return (
            group.length > 0 && (
              <section key={heading} aria-label={heading}>
                <h2>
                  {heading} <span>{group.length}</span>
                </h2>
                <ul>
                  {group.map((pr) => (
                    <li key={pr.id}>
                      <button type="button" className="app-home__pr" onClick={() => onOpenPr(pr.id)}>
                        <span className="app-home__title">{pr.title ?? `${pr.repo} #${pr.number}`}</span>
                        <span className="app-home__meta">
                          <span>
                            {pr.owner}/{pr.repo} #{pr.number}
                          </span>
                          {pr.role !== "author" && pr.author && <span>@{pr.author}</span>}
                          {pr.additions !== null && pr.deletions !== null && (
                            <DiffStats additions={pr.additions} deletions={pr.deletions} />
                          )}
                          {pr.sessionCount > 0 && <span>{plural(pr.sessionCount, "agent session")}</span>}
                        </span>
                      </button>
                      <span className="app-home__progress" data-started={Boolean(pr.sentAt || pr.decided) || undefined}>
                        {progress(pr)}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove ${pr.repo} #${pr.number} from the list`}
                        title="Remove from your list. The pull request stays open on GitHub."
                        onClick={() => onRemovePr(pr.id)}
                      >
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            )
          )
        })}

        <form onSubmit={(e) => void add(e)} noValidate>
          <Input
            ref={linkRef}
            label="Review another by its link"
            placeholder="https://github.com/owner/repo/pull/123"
            value={url}
            error={error}
            disabled={adding}
            onChange={(e) => {
              setUrl(e.target.value)
              setError(undefined)
            }}
          />
          <Button type="submit" loading={adding}>
            Open
          </Button>
        </form>
      </div>
    </main>
  )
}
