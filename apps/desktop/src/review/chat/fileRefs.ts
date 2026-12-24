/** `path/to/file.ts:12` references, and the only links we are willing to open. */

export interface FileRef {
  path: string
  line: number
}

const EXT =
  "(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|scss|html|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|zsh|sql|toml|yaml|yml|xml|svelte|vue|lock|txt)"
const PATH = `(?:[\\w@.+-]+/)*[\\w@.+-]*\\.${EXT}`
const SEARCH = new RegExp(`(?<![\\w./:@+-])(${PATH}):(\\d+)(?:-\\d+)?(?![\\w-])`, "g")

/** Repo-relative paths only: nothing absolute and nothing that climbs out. */
function safe(path: string) {
  return !path.startsWith("/") && !path.split("/").includes("..")
}

export function findFileRefs(text: string): { index: number; raw: string; ref: FileRef }[] {
  return [...text.matchAll(SEARCH)].flatMap((m) =>
    safe(m[1]!) ? [{ index: m.index, raw: m[0], ref: { path: m[1]!, line: Number(m[2]) } }] : [],
  )
}

export function parseFileRef(text: string): FileRef | null {
  const [found] = findFileRefs(text)
  return found && found.index === 0 && found.raw.length === text.length ? found.ref : null
}

/**
 * Validates that a URL is strictly `https://` without credentials per §4.8 (Untrusted content).
 * Rejects `http:`, `javascript:`, `data:`, `file:`, `mailto:`, protocol-relative `//`,
 * relative paths, and URLs containing a username or password.
 */
export function isSafeHttpsUrl(raw: string | undefined | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:") return null
    if (!parsed.hostname || parsed.username || parsed.password) return null
    return parsed.toString()
  } catch {
    return null
  }
}

export const httpsUrl = isSafeHttpsUrl
