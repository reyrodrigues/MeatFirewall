/**
 * Every pull request at a glance: those that wait for the person on top, then one field that searches the rest and
 * what is on GitHub and GitLab. Until it is dismissed, also how a review works. Opened with the logo.
 */
import { codeHostOf, toAppError, type FoundPR, type PRSummary } from "@meatfirewall/shared"
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { Brick, Button, DiffStats, Kbd, NoticeBanner, SearchInput } from "../components/index.ts"
import { groupPrs } from "../review/files/groups.ts"
import { formatRelativeTime } from "../settings/useSettings.ts"
import { couldNotSearch, hasTerms, Marked, markRegex, termsOf, useFoundPrs } from "./foundPrs.tsx"

export interface HomeScreenProps {
  prs: readonly PRSummary[]
  /** Whether the hosts have said which are theirs. */
  theirs: "asking" | "known" | "failed" | undefined
  /** Not seen before: explains the review first. */
  introduce: boolean
  onIntroduced(): void
  /** Undefined while the settings load. */
  hasModel: boolean | undefined
  letters: boolean
  autopilot: boolean
  onChooseModel(): void
  onOpenPr(prId: string): void
  /** Adds it to the list and opens it. */
  onOpenUrl(url: string): Promise<void>
  /** Adds it to the list. Resolves with its id. */
  onKeepUrl(url: string): Promise<string>
  onRemovePr(prId: string): void
  searchRef: RefObject<HTMLInputElement | null>
}

/** More than this waiting would push the search off the screen. */
const WAITING_SHOWN = 6
/** Without a search, only a taste of what is there. */
const FOUND_SHOWN = 5
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`
const textOf = (p: PRSummary | FoundPR) => `${p.owner}/${p.repo} #${p.number} ${p.title ?? ""} ${p.author ?? ""}`

function progress(pr: PRSummary): string {
  if (pr.sentAt) return pr.role === "author" ? "Context uploaded" : "Review sent"
  if (pr.decided)
    return pr.files ? `${Math.min(pr.decided, pr.files)} of ${plural(pr.files, "file")} decided` : `${plural(pr.decided, "file")} decided`
  return "Not started"
}

/** `api #231`, as the rows say it. */
const nameOfLink = (url: string) => url.replace(/^.*\/(?!-\/)([^/]+)\/(?:-\/)?(?:pull|merge_requests)\/(\d+).*$/i, "$1 #$2")

/** Two courses. */
const WALL = 8
/** One brick for the first decision, and the last only with the last one. */
function bricksOf(pr: PRSummary): number {
  if (pr.sentAt) return WALL
  if (!pr.decided) return 0
  if (!pr.files) return 1
  return pr.decided >= pr.files ? WALL : Math.min(WALL - 1, Math.max(1, Math.round((WALL * pr.decided) / pr.files)))
}
/** How high each wall was when it was last on screen. */
const lastBricks = new Map<string, number>()

/** The wall that the decisions build. Bricks laid since the last look drop into place. The words beside it say the same. */
function Wall({ pr }: { pr: PRSummary }) {
  const laid = bricksOf(pr)
  const [before] = useState(() => lastBricks.get(pr.id) ?? laid)
  useEffect(() => void lastBricks.set(pr.id, laid), [pr.id, laid])
  if (!laid) return null
  // From the ground up: the lower course is filled first, and drawn last.
  const course = (from: number) => (
    <span>
      {Array.from({ length: WALL / 2 }, (_, i) => from + i).map((i) => (
        <span key={i} style={{ "--nth": i - before } as CSSProperties}>
          <Brick state={i < laid ? "approved" : "open"} fresh={i >= before && i < laid} />
        </span>
      ))}
    </span>
  )
  return (
    <span className="app-home__wall" aria-hidden="true">
      {course(WALL / 2)}
      {course(0)}
    </span>
  )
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
          <b>Upload the context.</b> It puts one collapsed comment on the pull request, so whoever reviews next sees why the agent did what
          it did. Nothing is posted before that.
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
  theirs,
  introduce,
  onIntroduced,
  hasModel,
  letters,
  autopilot,
  onChooseModel,
  onOpenPr,
  onOpenUrl,
  onKeepUrl,
  onRemovePr,
  searchRef,
}: HomeScreenProps) {
  const [explain, setExplain] = useState(false)
  const [text, setText] = useState("")
  const [all, setAll] = useState(false)
  /** The one on its way into the list, and whether it opens then. */
  const [busy, setBusy] = useState<{ url: string; opens: boolean } | null>(null)
  const [failure, setFailure] = useState<{ url: string; message: string } | null>(null)
  /** Added while this is on screen. They stay in sight whatever is searched. */
  const [added, setAdded] = useState<readonly string[]>([])
  const [said, setSaid] = useState("")
  const page = useRef<HTMLDivElement>(null)
  const explains = introduce || explain

  const query = text.trim()
  const terms = useMemo(() => termsOf(query), [query])
  const regex = useMemo(() => markRegex(terms), [terms])
  const { online, last, asking, isUrl, retry } = useFoundPrs(query)

  const groups = useMemo(() => groupPrs(prs), [prs])
  const waiting = all ? groups.assigned : groups.assigned.slice(0, WAITING_SHOWN)
  const matches = (p: PRSummary) => isUrl || hasTerms(textOf(p), terms)
  const listed = (group: readonly PRSummary[]) => group.filter((p) => matches(p) || added.includes(p.id))
  const opened = listed(groups.opened)
  const others = listed(groups.others)
  const waitingMatches = query && !isUrl ? groups.assigned.filter(matches).length : 0

  const here = useMemo(() => new Map(prs.map((p) => [p.url.toLowerCase(), p])), [prs])
  // Until the answer is there, what it gave before is narrowed down here, so that the list does not blink.
  const found = (online ?? { prs: (last?.prs ?? []).filter((p) => hasTerms(textOf(p), terms)) }).prs.filter(
    (p) => !here.has(p.url.toLowerCase()),
  )
  const available = isUrl ? [] : query ? found : found.slice(0, FOUND_SHOWN)
  const linked = isUrl ? here.get(query.toLowerCase()) : undefined

  const add = async (url: string, opens: boolean, name: string) => {
    if (busy) return
    const from = document.activeElement
    setBusy({ url, opens })
    setFailure(null)
    try {
      if (opens) return await onOpenUrl(url)
      const id = await onKeepUrl(url)
      setAdded((ids) => [...ids, id])
      setSaid(`Added ${name} to your list.`)
      if (isUrl) setText("")
      // Its row has moved, so the keyboard would be nowhere.
      if (from instanceof HTMLElement && from !== searchRef.current) searchRef.current?.focus({ preventScroll: true })
    } catch (err) {
      setFailure({ url, message: toAppError(err).message })
    } finally {
      setBusy(null)
    }
  }
  const openLink = () => (linked ? onOpenPr(linked.id) : void add(query, true, nameOfLink(query)))

  /** Up and down go through the rows and the field, as they are on screen. */
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
    const field = e.target === searchRef.current
    if (field && e.key === "Escape") {
      e.preventDefault()
      if (text) setText("")
      else searchRef.current?.blur()
      return
    }
    if (field && e.key === "Enter" && isUrl) {
      e.preventDefault()
      return openLink()
    }
    const down = e.key === "ArrowDown" || (field && e.key === "Enter")
    if (!down && e.key !== "ArrowUp") return
    const stops = [...(page.current?.querySelectorAll<HTMLElement>(".app-home__pr, .app-home__find input") ?? [])]
    const at = stops.findIndex((s) => s === e.target)
    if (at < 0) return
    e.preventDefault()
    stops[at + (down ? 1 : -1)]?.focus()
  }

  const row = (pr: PRSummary) => (
    <li key={pr.id} data-new={added.includes(pr.id) || undefined}>
      <button type="button" className="app-home__pr" onClick={() => onOpenPr(pr.id)}>
        <span className="app-home__title">
          <Marked text={pr.title ?? `${pr.repo} #${pr.number}`} regex={isUrl ? null : regex} />
        </span>
        <span className="app-home__meta">
          {pr.waiting && <span className="app-home__why">{pr.waiting === "review" ? "Review requested" : "Assigned"}</span>}
          <span>
            <Marked text={`${pr.owner}/${pr.repo} #${pr.number}`} regex={isUrl ? null : regex} />
          </span>
          {pr.role !== "author" && pr.author && (
            <span>
              @<Marked text={pr.author} regex={isUrl ? null : regex} />
            </span>
          )}
          {pr.additions !== null && pr.deletions !== null && <DiffStats additions={pr.additions} deletions={pr.deletions} />}
          {pr.sessionCount > 0 && <span>{plural(pr.sessionCount, "agent session")}</span>}
        </span>
      </button>
      <span className="app-home__progress" data-started={Boolean(pr.sentAt || pr.decided) || undefined}>
        <Wall pr={pr} />
        {progress(pr)}
      </span>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Remove ${pr.repo} #${pr.number} from the list`}
        title={`Remove from your list. The pull request stays open on ${codeHostOf(pr.url).name}.`}
        onClick={() => onRemovePr(pr.id)}
      >
        Remove
      </Button>
    </li>
  )

  /** One that is not in the list yet. Its row opens it, which adds it too. */
  const candidate = (url: string, name: string, title: ReactNode, meta: ReactNode) => (
    <li key={url} data-add="">
      <button type="button" className="app-home__pr" disabled={Boolean(busy)} onClick={() => void add(url, true, name)}>
        <span className="app-home__title">{title}</span>
        <span className="app-home__meta">{meta}</span>
        {failure?.url === url && (
          <span className="app-home__failure" role="alert">
            It could not be added: {failure.message}
          </span>
        )}
      </button>
      {busy?.url === url && busy.opens && <span className="app-home__progress">Opening…</span>}
      <Button
        size="sm"
        aria-label={`Add ${name} to your list`}
        loading={busy?.url === url && !busy.opens}
        disabled={Boolean(busy)}
        onClick={() => void add(url, false, name)}
      >
        Add
      </Button>
    </li>
  )

  const section = (heading: string, count: number | null, rows: ReactNode) => (
    <section aria-label={heading}>
      <h2>
        {heading} {count !== null && <span>{count}</span>}
      </h2>
      <ul>{rows}</ul>
    </section>
  )

  const above = waitingMatches ? `${waitingMatches} above, in Assigned to you. ` : ""
  const nothing = query && !isUrl && !opened.length && !others.length && !available.length
  const status = isUrl
    ? linked
      ? "It is in your list already. Press Enter to open it."
      : "Press Enter to open it, or add it for later."
    : asking && query.length !== 1
      ? `${above}Searching online…`
      : online?.error || online?.failed
        ? `${above}${couldNotSearch(online)}`
        : nothing && query.length > 1 && !waitingMatches
          ? "No open pull request matches. Rare, or not on the menu."
          : `${above}${query ? (online?.more ? "There are more. Type more to narrow it down." : "") : "Searches your list and the repositories you work in."}`

  return (
    <main className="app-home" aria-label="Your pull requests">
      <div className="app-home__page" ref={page} onKeyDown={onKeyDown}>
        <header>
          <h1>Your pull requests</h1>
          {!explains && (
            <Button size="sm" variant="ghost" onClick={() => setExplain(true)}>
              How a review works
            </Button>
          )}
        </header>

        {explains && <HowItWorks letters={letters} autopilot={autopilot} onClose={() => (setExplain(false), onIntroduced())} />}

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

        <section aria-label="Assigned to you">
          <h2>Assigned to you {groups.assigned.length > 0 && <span>{groups.assigned.length}</span>}</h2>
          {waiting.length > 0 ? (
            <ul>{waiting.map(row)}</ul>
          ) : (
            <p className="app-home__none" role="status">
              {theirs === "asking"
                ? "Looking for what is waiting for you…"
                : theirs === "failed"
                  ? "What is waiting for you could not be read in full. It is tried again when you come back to this window."
                  : "The smoker's empty. Suspicious, but enjoy it."}
            </p>
          )}
          {groups.assigned.length > WAITING_SHOWN && (
            <Button size="sm" variant="ghost" className="app-home__all" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show all ${groups.assigned.length}`}
            </Button>
          )}
        </section>

        <div className="app-home__find" role="search">
          <SearchInput
            ref={searchRef}
            aria-label="Find a pull request"
            placeholder="Find a pull request, or paste its link"
            shortcut="⌘N"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={200}
            value={text}
            onValueChange={(next) => {
              setText(next)
              setFailure(null)
              setSaid("")
            }}
          />
          <p role="status">
            <span>{said || status}</span>
            {!said && (online?.error || online?.failed) && (
              <Button size="sm" variant="ghost" onClick={retry}>
                Try again
              </Button>
            )}
          </p>
        </div>

        {isUrl && !linked && (
          <section aria-label="From the link">
            <ul>{candidate(query, nameOfLink(query), "Open this pull request", <span>{query}</span>)}</ul>
          </section>
        )}
        {opened.length > 0 && section("Opened by you", opened.length, opened.map(row))}
        {others.length > 0 && section("Others in your list", others.length, others.map(row))}
        {available.length > 0 &&
          section(
            "Available to add",
            null,
            available.map((p) =>
              candidate(
                p.url,
                `${p.repo} #${p.number}`,
                <Marked text={p.title} regex={regex} />,
                <>
                  <span>
                    <Marked text={`${p.owner}/${p.repo} #${p.number}`} regex={regex} />
                  </span>
                  {p.author && (
                    <span>
                      @<Marked text={p.author} regex={regex} />
                    </span>
                  )}
                  {p.state === "draft" && <span>Draft</span>}
                  <span>Updated {formatRelativeTime(Date.parse(p.updatedAt))}</span>
                </>,
              ),
            ),
          )}
      </div>
    </main>
  )
}
