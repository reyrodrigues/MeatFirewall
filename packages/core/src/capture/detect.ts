/** Noticing `gh pr create` and PR URLs. The command check matches src/detect.ts. */

/** Split a shell command on unquoted `;`, `&&`, `||`, `|` and newlines. */
function shellSegments(text: string): string[] {
  const segments: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === "\\" && quote === '"') {
        current += ch + (text[i + 1] ?? "")
        i++
      } else {
        if (ch === quote) quote = null
        current += ch
      }
      continue
    }
    if (ch === "\\") {
      current += ch + (text[i + 1] ?? "")
      i++
    } else if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
    } else if (ch === "\n" || ch === ";" || ch === "|" || (ch === "&" && text[i + 1] === "&")) {
      segments.push(current)
      current = ""
      if ((ch === "&" || ch === "|") && text[i + 1] === ch) i++
    } else {
      current += ch
    }
  }
  segments.push(current)
  return segments
}

const PR_CREATE_RE = /^[\s({]*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:command\s+|exec\s+)?gh\s+pr\s+create\b/

/** The shell segments that really run `gh pr create`; mentions (heredocs, quotes, echo) do not count. */
export function prCreateSegments(command: string): string[] {
  const withoutHeredocs = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, "<<$2$3")
  return shellSegments(withoutHeredocs).filter((seg) => PR_CREATE_RE.test(seg))
}

export const isPRCreateCommand = (command: string): boolean => prCreateSegments(command).length > 0

export interface ParsedPR {
  id: string
  url: string
  owner: string
  repo: string
  number: number
}

const STRICT_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,8})\/?$/

/** Only a canonical github.com PR URL, nothing around it. */
export function parseStrictPRUrl(url: string): ParsedPR | undefined {
  const m = STRICT_URL_RE.exec(url)
  if (!m) return undefined
  const [, owner, repo, num] = m as unknown as [string, string, string, string]
  if (/^\.+$/.test(repo)) return undefined
  const number = Number(num)
  return { id: `${owner}-${repo}-${number}`, url: `https://github.com/${owner}/${repo}/pull/${number}`, owner, repo, number }
}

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
