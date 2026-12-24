/** Searches GitHub and every GitLab the person is signed in to, as if they were one. */
import { AppError, toAppError, type FoundPR } from "@meatfirewall/shared"
import type { GitLabLogin } from "../gitlab/auth.ts"
import type { Clock, PRSearch } from "../ports.ts"

/** Results that are shown at once. */
export const SHOWN = 20

/** Kept while it is fresh, shared while it is on its way, and forgotten when it failed. */
export function kept<T>(clock: Clock, ttl: number, load: () => Promise<T>): () => Promise<T> {
  let last: { at: number; value: Promise<T> } | undefined
  return () => {
    if (last && clock.now() - last.at < ttl) return last.value
    const mine = { at: clock.now(), value: load() }
    last = mine
    mine.value.catch(() => last === mine && (last = undefined))
    return mine.value
  }
}

/** Best match first, then the latest. */
export function shown(prs: FoundPR[], more: boolean, rank: (p: FoundPR) => number) {
  const sorted = [...prs].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))
  return { prs: sorted.slice(0, SHOWN), more: more || sorted.length > SHOWN }
}

const NOT_SET_UP = new Set(["tool_missing", "gh_unauthenticated"])

export interface SearchesOptions {
  github: PRSearch
  gitlab(host: string): PRSearch
  /** Every GitLab that glab knows. */
  logins(): Promise<GitLabLogin[]>
}

export function createSearches({ github, gitlab, logins }: SearchesOptions): PRSearch {
  const clients = new Map<string, PRSearch>()
  const gitlabAt = (host: string) => clients.get(host) ?? clients.set(host, gitlab(host)).get(host)!
  // Without glab there is none, and that is nothing to report.
  const signedIn = () =>
    logins().then(
      (all) => all.filter((l) => l.login).map((l) => l.host),
      (): string[] => [],
    )

  /** What each host answered. One that is not set up is left out, unless there is no other. */
  async function each<T>(ask: (s: PRSearch) => Promise<T>): Promise<{ answers: T[]; failed: string[] }> {
    const settle = (host: string, s: PRSearch) =>
      ask(s).then(
        (value) => ({ host, value }),
        (err) => ({ host, error: toAppError(err) }),
      )
    // GitHub does not wait for glab to say who is signed in.
    const [first, rest] = await Promise.all([
      settle("github.com", github),
      signedIn().then((hosts) => Promise.all(hosts.map((host) => settle(host, gitlabAt(host))))),
    ])
    const all = [first, ...rest]
    const errors = all.flatMap((r) => ("error" in r ? [r] : []))
    const real = errors.filter((r) => !NOT_SET_UP.has(r.error.code))
    if (errors.length === all.length) throw (real[0] ?? errors[0]!).error
    return { answers: all.flatMap((r) => ("value" in r ? [r.value] : [])), failed: real.map((r) => r.host) }
  }

  return {
    async mine() {
      const { answers, failed } = await each((s) => s.mine())
      return { prs: answers.flatMap((a) => a.prs), complete: answers.flatMap((a) => a.complete), failed }
    },

    async find(query) {
      const { answers, failed } = await each((s) => s.find(query))
      // Each has put its best first, so with a query the places count.
      const placed = answers.flatMap((a) => a.prs.map((p, i) => [p, i] as const))
      const place = new Map(placed.map(([p, i]) => [p.url, i]))
      const more = answers.some((a) => a.more)
      return {
        ...shown(
          placed.map(([p]) => p),
          more,
          query.trim() ? (p) => place.get(p.url)! : () => 0,
        ),
        ...(failed.length ? { failed } : {}),
      }
    },

    async reviewComments(owner, repo, onRead, host = "github.com") {
      if (host === "github.com") return github.reviewComments(owner, repo, onRead)
      if (!(await signedIn()).includes(host)) throw new AppError("gh_unauthenticated", `Sign in to ${host} first, with glab auth login.`)
      return gitlabAt(host).reviewComments(owner, repo, onRead)
    },
  }
}
