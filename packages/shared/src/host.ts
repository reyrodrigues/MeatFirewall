/** Where a pull request lives: GitHub, or a GitLab (gitlab.com or a company's own). Told from its address. */

export type HostKind = "github" | "gitlab"

export interface CodeHost {
  kind: HostKind
  /** "github.com", "gitlab.com", "gitlab.example.com". */
  host: string
  name: "GitHub" | "GitLab"
  /** The person's command line tool that every request goes through. */
  cli: "gh" | "glab"
  signIn: string
  /** What the host calls it. */
  noun: "pull request" | "merge request"
  /** Before the number: `#12` or `!12`. */
  mark: "#" | "!"
}

const GITHUB: CodeHost = {
  kind: "github",
  host: "github.com",
  name: "GitHub",
  cli: "gh",
  signIn: "gh auth login",
  noun: "pull request",
  mark: "#",
}

export const gitlabHost = (host: string): CodeHost => ({
  kind: "gitlab",
  host,
  name: "GitLab",
  cli: "glab",
  noun: "merge request",
  mark: "!",
  signIn: host === "gitlab.com" ? "glab auth login" : `glab auth login --hostname ${host}`,
})

export interface MRAddress {
  id: string
  url: string
  owner: string
  repo: string
  number: number
}

/** One part of a GitLab path. It cannot start with "-", which GitLab keeps for its own pages. */
const GITLAB_PART = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,254}$/
/** No port: `glab` takes none. */
const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/

const dots = (s: string) => /^\.+$/.test(s)

/** `owner` is the whole group path: "group/subgroup". */
export const validGitLabRepo = (owner: string, repo: string): boolean => {
  const parts = [...owner.split("/"), repo]
  return parts.length <= 21 && parts.every((p) => GITLAB_PART.test(p) && !dots(p))
}
export const validHostname = (host: string): boolean => HOSTNAME.test(host)

const GITLAB_URL = /^https:\/\/([^/?#\s:@]+)\/([^?#\s]+?)\/([^/?#\s]+)\/-\/merge_requests\/([1-9][0-9]{0,8})(?:[/?#]\S*)?$/i

/**
 * The merge request an address names, spelled one way. Matches the raw text on purpose:
 * `new URL` would normalise "..", "%2e" and backslashes into another path before it could be checked.
 */
export function parseMRUrl(input: string): MRAddress | undefined {
  const gl = GITLAB_URL.exec(input.trim())
  if (!gl) return undefined
  const [, rawHost, owner, repo, num] = gl as unknown as [string, string, string, string, string]
  const host = rawHost.toLowerCase()
  if (!validHostname(host) || /(^|\.)github\.com$/.test(host) || !validGitLabRepo(owner, repo)) return undefined
  // The host is part of the id, so it can never be a GitHub one: those owners have no dots.
  return {
    id: `${host}-${owner.replaceAll("/", "-")}-${repo}-${num}`,
    url: `https://${host}/${owner}/${repo}/-/merge_requests/${num}`,
    owner,
    repo,
    number: Number(num),
  }
}

/** The host of a pull request that is already in the app. */
export function codeHostOf(url: string): CodeHost {
  const m = GITLAB_URL.exec(url)
  return m ? gitlabHost(m[1]!.toLowerCase()) : GITHUB
}

/** The same pull request, however its address is spelled. Hosts ignore case in names, and ids do not tell `a-b/c` from `a/b-c`. */
export function samePR(a: Omit<MRAddress, "id">, b: Omit<MRAddress, "id">): boolean {
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase()
  return a.number === b.number && same(a.owner, b.owner) && same(a.repo, b.repo) && codeHostOf(a.url).host === codeHostOf(b.url).host
}
