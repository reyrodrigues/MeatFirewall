import { AppError } from "@meatfirewall/shared"

/** GitHub logins; "_" appears in Enterprise Managed Users' logins. */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const STRICT_OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const REPO = /^[A-Za-z0-9._-]{1,100}$/
const PR_URL =
  /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9][0-9]{0,8})(?:\/(?:files|commits|checks|changes|conflicts)(?:\/[A-Za-z0-9._-]+)*)?\/?(?:[?#]\S*)?$/i
const STRICT_PR_URL = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9][0-9]{0,8})\/?$/

export interface PRLocation {
  id: string
  url: string
  owner: string
  repo: string
  number: number
}

export const validRepo = (owner: string, repo: string) => OWNER.test(owner) && REPO.test(repo) && !/^\.+$/.test(repo)

/** Owner, repo and number end up in API paths, so anything unexpected is refused. */
export function assertPRKey(pr: { owner: string; repo: string; number: number }): void {
  if (!validRepo(pr.owner, pr.repo) || !Number.isSafeInteger(pr.number) || pr.number <= 0)
    throw new AppError("invalid_input", "This pull request has an invalid owner, repository or number.")
}

/**
 * Matches the raw text on purpose: `new URL` would normalise "..", "%2e" and backslashes
 * into a different path before it could be checked.
 */
export function tryParsePRUrl(input: string, opts?: { strict?: boolean }): PRLocation | undefined {
  const strict = opts?.strict === true
  const raw = strict ? input : input.trim()
  const m = (strict ? STRICT_PR_URL : PR_URL).exec(raw)
  const [, owner, repo, num] = m ?? []
  if (!owner || !repo || !num || !validRepo(owner, repo)) return undefined
  if (strict && !STRICT_OWNER.test(owner)) return undefined
  const number = Number(num)
  return { id: `${owner}-${repo}-${number}`, url: `https://github.com/${owner}/${repo}/pull/${number}`, owner, repo, number }
}

export function parsePRUrl(input: string): PRLocation {
  const parsed = tryParsePRUrl(input)
  if (!parsed) throw new AppError("invalid_url", "Enter a pull request address like https://github.com/owner/repo/pull/123")
  return parsed
}
