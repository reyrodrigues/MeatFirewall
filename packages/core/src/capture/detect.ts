/** Noticing `gh pr create` and PR URLs. The command check matches src/detect.ts. */
import { tryParsePRUrl, type PRLocation } from "../github/url.ts"
import { HEREDOC_BODY, shellSegments } from "../sessions/shell.ts"

const PR_CREATE_RE = /^[\s({]*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:command\s+|exec\s+)?gh\s+pr\s+create\b/

/** The shell segments that really run `gh pr create`; mentions (heredocs, quotes, echo) do not count. */
export function prCreateSegments(command: string): string[] {
  const withoutHeredocs = command.replace(HEREDOC_BODY, "<<$2$3")
  return shellSegments(withoutHeredocs).filter((seg) => PR_CREATE_RE.test(seg))
}

export const isPRCreateCommand = (command: string): boolean => prCreateSegments(command).length > 0

export type ParsedPR = PRLocation

/** Only a canonical github.com PR URL, nothing around it. */
export const parseStrictPRUrl = (url: string): ParsedPR | undefined => tryParsePRUrl(url, { strict: true })

const URL_IN_TEXT = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/

/** `gh pr create` prints the URL on its own line; prefer that over a URL mentioned in prose. */
export function extractPRUrl(text: string): string | undefined {
  for (const line of text.split("\n")) {
    const found = parseStrictPRUrl(line.trim())
    if (found) return found.url
  }
  const match = URL_IN_TEXT.exec(text)
  return match ? parseStrictPRUrl(match[0])?.url : undefined
}
