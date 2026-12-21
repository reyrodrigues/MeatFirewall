/** `path/to/file.ts:12` references, and the only links we are willing to open. */

export interface FileRef { path: string; line: number }

const EXT = "(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|scss|html|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|zsh|sql|toml|yaml|yml|xml|svelte|vue|lock|txt)"
const PATH = `(?:[\\w@.+-]+/)*[\\w@.+-]*\\.${EXT}`
const SEARCH = new RegExp(`(?<![\\w./:@+-])(${PATH}):(\\d+)(?:-\\d+)?(?![\\w-])`, "g")

/** Repo-relative paths only: nothing absolute and nothing that climbs out. */
function safe(path: string) {
  return !path.startsWith("/") && !path.split("/").includes("..")
}

export function findFileRefs(text: string): { index: number; raw: string; ref: FileRef }[] {
  return [...text.matchAll(SEARCH)].flatMap((m) =>
    safe(m[1]!) ? [{ index: m.index, raw: m[0], ref: { path: m[1]!, line: Number(m[2]) } }] : [])
}

export function parseFileRef(text: string): FileRef | null {
  const [found] = findFileRefs(text)
  return found && found.index === 0 && found.raw.length === text.length ? found.ref : null
}

export function httpsUrl(href: string | undefined): string | null {
  if (!href || !/^https:\/\//i.test(href)) return null
  try {
    const url = new URL(href)
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}
