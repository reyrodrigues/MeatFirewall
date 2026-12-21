import { AppError } from "@meatfirewall/shared"

/** GitHub logins; "_" appears in Enterprise Managed Users' logins. */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const REPO = /^[A-Za-z0-9._-]{1,100}$/
const PR_URL = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/([1-9][0-9]{0,8})(?:\/(?:files|commits|checks|changes|conflicts)(?:\/[A-Za-z0-9._-]+)*)?\/?(?:[?#]\S*)?$/i

export interface PRLocation { id: string; url: string; owner: string; repo: string; number: number }

export const validRepo = (owner: string, repo: string) => OWNER.test(owner) && REPO.test(repo) && repo !== "." && repo !== ".."

/** Owner, repo and number end up in API paths, so anything unexpected is refused. */
export function assertPRKey(pr: { owner: string; repo: string; number: number }): void {
  if (!validRepo(pr.owner, pr.repo) || !Number.isSafeInteger(pr.number) || pr.number <= 0)
    throw new AppError("invalid_input", "This pull request has an invalid owner, repository or number.")
}

/**
 * Matches the raw text on purpose: `new URL` would normalise "..", "%2e" and backslashes
 * into a different path before it could be checked.
 */
export function parsePRUrl(input: string): PRLocation {
  const m = input.trim().match(PR_URL)
  const [, owner, repo, num] = m ?? []
  if (!owner || !repo || !num || !validRepo(owner, repo))
    throw new AppError("invalid_url", "Enter a pull request address like https://github.com/owner/repo/pull/123")
  const number = Number(num)
  return { id: `${owner}-${repo}-${number}`, url: `https://github.com/${owner}/${repo}/pull/${number}`, owner, repo, number }
}
