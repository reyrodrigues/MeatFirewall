/** peers.*: the review comments of colleagues, read from GitHub when the person asks and kept here. */
import { AppError, codeHostOf, type Output } from "@meatfirewall/shared"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"
import { errorInfo, safeError } from "./errors.ts"

export function createPeerHandlers(deps: ServerDeps): Pick<Handlers, "peers.list" | "peers.import" | "peers.delete"> {
  const { store, github, prSearch, events, logger } = deps
  /** Kept here and not in the window, which may be left and come back to. */
  const reading = new Map<string, number>()
  const failed = new Map<string, string>()
  const keyOf = (r: { owner: string; repo: string }) => `${r.owner}/${r.repo}`.toLowerCase()

  /** The repositories of the pull requests here, and those that were read before. */
  function list(): Output<"peers.list"> {
    const all = new Map<string, Output<"peers.list">["repos"][number]>()
    for (const pr of store.listPRs())
      if (codeHostOf(pr.url).kind === "github") all.set(keyOf(pr), { owner: pr.owner, repo: pr.repo, comments: 0, people: [], at: null })
    for (const { owner, repo, at, comments } of store.listPeerRepos()) {
      const count = new Map<string, number>()
      for (const c of comments) count.set(c.author, (count.get(c.author) ?? 0) + 1)
      all.set(keyOf({ owner, repo }), {
        owner,
        repo,
        at,
        comments: comments.length,
        people: [...count].sort((a, b) => b[1] - a[1]).map(([name]) => name),
      })
    }
    const repos = [...all.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
    return {
      repos: repos.map((r) => {
        const [now, why] = [reading.get(keyOf(r)), failed.get(keyOf(r))]
        return { ...r, ...(now === undefined ? {} : { reading: now }), ...(why === undefined ? {} : { failed: why }) }
      }),
    }
  }

  async function read(owner: string, repo: string): Promise<void> {
    const key = keyOf({ owner, repo })
    try {
      const me = await github.viewer()
      // Without it, the person's own comments would come back as a colleague's.
      if (!me) throw new AppError("gh_unauthenticated", "Sign in to GitHub first: run gh auth login.")
      const comments = await prSearch.reviewComments(owner, repo, (looked) => {
        reading.set(key, looked)
        events.emit("peers.changed", {})
      })
      store.putPeerComments(
        owner,
        repo,
        comments.filter((c) => c.author.toLowerCase() !== me.toLowerCase()),
      )
    } catch (err) {
      failed.set(key, safeError(err).message)
      logger.warn("importing review comments failed", errorInfo(err))
    } finally {
      reading.delete(key)
      events.emit("peers.changed", {})
    }
  }

  return {
    "peers.list": list,
    // Many pages can take longer than a call may, so it goes on after the answer.
    "peers.import": ({ owner, repo }) => {
      const key = keyOf({ owner, repo })
      if (!list().repos.some((r) => keyOf(r) === key))
        throw new AppError("not_found", "No pull request of that repository is in MeatFirewall.")
      if (!reading.has(key)) {
        failed.delete(key)
        reading.set(key, 0)
        void read(owner, repo)
      }
      return list()
    },
    "peers.delete": ({ owner, repo }) => {
      failed.delete(keyOf({ owner, repo }))
      store.putPeerComments(owner, repo, null)
      return list()
    },
  }
}
