/** Changes a human only needs to glance at: pure renames and user-configured patterns. */
import { isPureRename, type PRFile } from "@meatfirewall/shared"

const PATTERN_CACHE_LIMIT = 500
const patternCache = new Map<string, RegExp | undefined>()

/**
 * A user pattern is a glob: `*` and `?` stay inside one path segment, `**` crosses them. As in
 * .gitignore, a pattern with no slash (other than a trailing one) matches at any depth, and a
 * pattern naming a directory covers what is in it.
 */
function patternToRegExp(pattern: string): RegExp | undefined {
  if (patternCache.has(pattern)) return patternCache.get(pattern)
  let p = pattern.trim()
  let re: RegExp | undefined
  if (p && !p.startsWith("#")) {
    const directoryOnly = p.endsWith("/")
    p = p.replace(/\/+$/, "")
    const anchored = p.includes("/")
    p = p.replace(/^\/+/, "")
    if (p) {
      const body = p.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) => {
        if (token === "**/") return "(?:.*/)?"
        if (token === "**") return ".*"
        if (token === "*") return "[^/]*"
        if (token === "?") return "[^/]"
        return `\\${token}`
      })
      re = new RegExp(`${anchored ? "^" : "(^|/)"}${body}${directoryOnly ? "/" : "(/|$)"}`)
    }
  }
  if (patternCache.size >= PATTERN_CACHE_LIMIT) patternCache.clear()
  patternCache.set(pattern, re)
  return re
}

export function matchesPattern(path: string, pattern: string): boolean {
  return patternToRegExp(pattern)?.test(path) ?? false
}

/**
 * `diff` is the file's unified diff, if there is one. `patterns` come from settings.
 * Lockfiles, generated-looking paths, and binaries are NOT exempt by default — they require
 * a verdict unless the person explicitly opts them out via `lowTouchPatterns`.
 */
export function lowTouchReason(f: PRFile, diff: string | undefined, patterns: readonly string[] = []): string | undefined {
  if (isPureRename(f, diff)) return `Moved from ${f.previousPath} without content changes.`
  const own = patterns.find((p) => matchesPattern(f.path, p))
  if (own !== undefined) return `Matches your low-touch pattern "${own.trim()}".`
  return undefined
}
