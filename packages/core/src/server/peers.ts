/** peers.*: the review comments of colleagues, read from GitHub or GitLab when the person asks and kept here. */
import { AppError, codeHostOf, gitlabHost, type Output } from "@meatfirewall/shared"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"
import { errorInfo, safeError } from "./errors.ts"

export function createPeerHandlers(deps: ServerDeps): Pick<Handlers, "peers.list" | "peers.import" | "peers.delete"> {
  const { store, github, prSearch, events, logger } = deps
  /** Kept here and not in the window, which may be left and come back to. */
  const reading = new Map<string, number>()
  const failed = new Map<string, string>()
  type Repo = { owner: string; repo: string; host?: string }
  const keyOf = (r: Repo) => `${r.host ? `${r.host}/` : ""}${r.owner}/${r.repo}`.toLowerCase()
  /** GitHub goes without saying. */
  const hostOf = (url: string) => {
    const { kind, host } = codeHostOf(url)
    return kind === "github" ? {} : { host }
  }

  /** The repositories of the pull requests here, and those that were read before. */
  function list(): Output<"peers.list"> {
    const all = new Map<string, Output<"peers.list">["repos"][number]>()
    for (const pr of store.listPRs()) {
      const repo = { owner: pr.owner, repo: pr.repo, ...hostOf(pr.url) }
      all.set(keyOf(repo), { ...repo, comments: 0, people: [], at: null })
    }
    for (const { owner, repo, host, at, comments } of store.listPeerRepos()) {
      const count = new Map<string, number>()
      for (const c of comments) count.set(c.author, (count.get(c.author) ?? 0) + 1)
      const key = { owner, repo, ...(host ? { host } : {}) }
      all.set(keyOf(key), {
        ...key,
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

  async function read({ owner, repo, host }: Repo): Promise<void> {
    const key = keyOf({ owner, repo, host })
    try {
      const pr = store.listPRs().find((p) => keyOf({ owner: p.owner, repo: p.repo, ...hostOf(p.url) }) === key)
      const me = await github.viewer(pr ? { pr } : undefined)
      // Without it, the person's own comments would come back as a colleague's.
      if (!me)
        throw new AppError(
          "gh_unauthenticated",
          `Sign in to ${host ? "GitLab" : "GitHub"} first: run ${host ? gitlabHost(host).signIn : "gh auth login"}.`,
        )
      const comments = await prSearch.reviewComments(
        owner,
        repo,
        (looked) => {
          reading.set(key, looked)
          events.emit("peers.changed", {})
        },
        host,
      )
      store.putPeerComments(
        owner,
        repo,
        comments.filter((c) => c.author.toLowerCase() !== me.toLowerCase()),
        host,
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
    "peers.import": (repo) => {
      const key = keyOf(repo)
      if (!list().repos.some((r) => keyOf(r) === key))
        throw new AppError("not_found", "No pull request of that repository is in MeatFirewall.")
      if (!reading.has(key)) {
        failed.delete(key)
        reading.set(key, 0)
        void read(repo)
      }
      return list()
    },
    "peers.delete": ({ owner, repo, host }) => {
      failed.delete(keyOf({ owner, repo, host }))
      store.putPeerComments(owner, repo, null, host)
      return list()
    },
  }
}
