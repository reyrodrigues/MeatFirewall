/** Finding pull requests on GitHub and GitLab, for the search (⌘K) and the home screen. */
import { toAppError, type FoundPR } from "@meatfirewall/shared"
import { Fragment, memo, useCallback, useEffect, useState } from "react"
import { useCore } from "../bridge/index.tsx"

/** Longer than for a search in the app: each of these goes to the hosts. */
const ONLINE_DELAY_MS = 350
const PR_URL = /^https:\/\/\S+\/(?:pull|merge_requests)\/\d+\S*$/i

export interface FoundPrs {
  query: string
  prs: FoundPR[]
  more: boolean
  /** Hosts that could not be searched. The others were. */
  failed?: string[]
  error?: string
}

const nameOfHost = (host: string) => ({ "github.com": "GitHub", "gitlab.com": "GitLab" })[host] ?? host
export const couldNotSearch = (found: Pick<FoundPrs, "error" | "failed">): string =>
  found.error
    ? `Pull requests could not be searched online: ${found.error}`
    : `${(found.failed ?? []).map(nameOfHost).join(" and ")} could not be searched.`

export const termsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean)
export const hasTerms = (text: string, terms: readonly string[]) => terms.every((t) => text.toLowerCase().includes(t))

/** `query` is trimmed. Without one, it is the open ones, latest first. */
export function useFoundPrs(query: string) {
  const core = useCore()
  const [last, setLast] = useState<FoundPrs | null>(null)
  const [tries, setTries] = useState(0)
  const isUrl = PR_URL.test(query)
  // One letter is in almost every title.
  const searches = !isUrl && query.length !== 1
  useEffect(() => {
    if (!searches) return
    let stale = false
    const timer = setTimeout(
      () => {
        core.call("prs.find", { query }).then(
          (r) => !stale && setLast({ query, ...r }),
          (err) => !stale && setLast({ query, prs: [], more: false, error: toAppError(err).message }),
        )
      },
      query ? ONLINE_DELAY_MS : 0,
    )
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [core, query, searches, tries])
  const retry = useCallback(() => {
    setLast(null)
    setTries((n) => n + 1)
  }, [])
  const online = last?.query === query && !isUrl ? last : null
  return {
    /** The answer for this query. */
    online,
    /** The latest answer, maybe for what was typed before. */
    last,
    asking: searches && !online,
    isUrl,
    retry,
  }
}

/** Finds `query` in a text, for `Marked`. */
export const markRegex = (words: readonly string[]) =>
  words.length ? new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi") : null

/** `text` with every match of `regex` marked. */
export const Marked = memo(function Marked({ text, regex }: { text: string; regex: RegExp | null }) {
  if (!regex) return text
  const parts = text.split(regex)
  return parts.map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))
})
