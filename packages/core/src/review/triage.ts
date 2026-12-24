// What to read first, and what not at all, in a pull request that came without context. The model
// that works out what it is for also ranks its files and names those with nothing to review. The diff
// and the commits are written by others, so its word alone hides nothing: the file's own brief, which
// is a second look at the whole diff, must find nothing either, and some files are always shown.
import { hasHiddenUnicode, type Brief, type PRDetails, type PRFile, type PRRecord, type WrittenContext } from "@meatfirewall/shared"
import type { Store } from "../ports.ts"
import { writtenFor, writtenKey } from "./written.ts"

/** What runs, what decides which code gets installed, who may do what, and what instructs agents. */
const ALWAYS_SHOWN: RegExp[] = [
  /(^|\/)\.(github|gitlab|circleci|buildkite|husky|claude|cursor|vscode|devcontainer)\//i,
  /(^|\/)(\.gitlab-ci\.yml|azure-pipelines[^/]*\.yml|jenkinsfile[^/]*|(docker|container)file[^/]*|[^/]*\.dockerfile|(docker-)?compose[^/]*\.ya?ml|makefile|justfile|rakefile|procfile)$/i,
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(lock|workspace)\.yaml|bun\.lockb|deno\.jsonc?|go\.(mod|sum|work)|requirements[^/]*\.(txt|in)|pyproject\.toml|setup\.(py|cfg)|pipfile|cargo\.toml|gemfile|composer\.json|pom\.xml|packages\.config|package\.(swift|resolved)|podfile|pubspec\.yaml)$/i,
  /\.(lock|gradle|gradle\.kts|csproj|gemspec|sql|sh|bash|zsh|ps1|bat|cmd|tf|tfvars|pem|key|crt)$/i,
  /\.config\.[cm]?[jt]s$/i,
  /(^|\/)(\.env[^/]*|\.npmrc|\.yarnrc[^/]*|\.gitattributes|\.gitmodules|\.mcp\.json|codeowners|(claude|agents|gemini)[^/]*\.md)$/i,
  /(^|\/)migrations?\//i,
]

/** Longer lines are cut in the prompts, so no model has read them whole. */
const MAX_LINE = 2_000

/** Whether a person has to look, whatever a model says. */
export function mustLook(file: PRFile, diff: string | undefined): boolean {
  if (!diff || file.status === "removed") return true
  if ([file.path, file.previousPath].some((p) => p && ALWAYS_SHOWN.some((re) => re.test(p)))) return true
  if (/^(old mode|new mode|new file mode 100755|GIT binary patch|Binary files )/m.test(diff)) return true
  return hasHiddenUnicode(diff) || diff.split("\n").some((l) => l.length > MAX_LINE)
}

const foundNothing = (b: Brief | undefined, hash: string): boolean =>
  // One the author uploaded is no second look: they could hide a file with it.
  b !== undefined &&
  b.origin !== "imported" &&
  !b.error &&
  !b.lowTouch &&
  b.diffHash === hash &&
  b.severity <= 2 &&
  b.intent === "matches" &&
  b.concerns.length === 0

export interface Triage {
  /** Paths, most important first. Empty when nothing ranked them. */
  order: string[]
  /** Why nobody has to review this file, if nobody has to. */
  skipReason(file: PRFile, diff: string | undefined, hash: string): string | undefined
}

const NONE: Triage = { order: [], skipReason: () => undefined }

export const namesForSkipping = (c: WrittenContext | undefined, path: string): boolean => Boolean(c?.skip && Object.hasOwn(c.skip, path))

/** The file list, the briefs and publishing all ask here, so that they agree. Without `details` it is unknown whether the ranking still holds. */
export function triage(
  store: Pick<Store, "getCache" | "getRemoteContext" | "listBriefs" | "listFileStates">,
  pr: PRRecord,
  details: PRDetails | undefined,
): Triage {
  const context = details && writtenFor(store, pr, writtenKey({ details, files: [], diffs: {} }))
  if (!context) return NONE
  const briefs = new Map(store.listBriefs(pr.id).map((b) => [b.path, b]))
  // Once a person has decided on a file, it stays with the ones they reviewed.
  const decided = new Set(
    store
      .listFileStates(pr.id)
      .filter((s) => s.verdict)
      .map((s) => s.path),
  )
  const doubts = [...context.unannounced, ...context.unsupported, ...context.questions]
  return {
    order: context.order ?? [],
    skipReason(file, diff, hash) {
      if (!namesForSkipping(context, file.path) || decided.has(file.path) || mustLook(file, diff)) return undefined
      if (doubts.some((d) => d.includes(file.path)) || !foundNothing(briefs.get(file.path), hash)) return undefined
      return `${context.skip![file.path]!.replace(/\.$/, "")}, says your model`
    },
  }
}
