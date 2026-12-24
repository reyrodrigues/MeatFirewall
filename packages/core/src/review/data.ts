// What the prompts are built from: the PR as GitHub has it and its authoring history.
import { AppError, type FileSessionLink, type PRDetails, type PRFile, type PRRecord } from "@meatfirewall/shared"
import type { PRCommit, SessionTranscript } from "../ports.ts"
import type { ReviewDeps } from "./types.ts"
import { lacksContext, readWritten, renderWritten, writtenKey } from "./written.ts"

export interface PRData {
  details?: PRDetails
  files: PRFile[]
  diffs: Record<string, string>
}

/**
 * A diff that could not be downloaded is a failure: without it hashes change, and good briefs
 * would be written again over themselves. (The GitHub client already copes with a diff that is
 * too large.) `tolerateDiffs` is for callers that write no brief and can use the file patches.
 */
export async function loadPR(deps: ReviewDeps, pr: PRRecord, opts: { tolerateDiffs?: boolean } = {}): Promise<PRData> {
  const [details, files, diffs] = await Promise.all([
    deps.github.details(pr).then(
      (r) => r.data,
      () => undefined,
    ),
    deps.github.files(pr).then((r) => r.data),
    deps.github.diffs(pr).then(
      (r) => r.data,
      (err) => {
        if (!opts.tolerateDiffs) throw err
        return {}
      },
    ),
  ])
  return { details, files, diffs }
}

export const diffOf = (deps: ReviewDeps, data: PRData, file: PRFile): string | undefined => deps.diff.fileDiff(file, data.diffs)
export const hashOf = (deps: ReviewDeps, data: PRData, file: PRFile): string => deps.diff.diffHash(file, diffOf(deps, data, file))

export function requirePR(deps: ReviewDeps, prId: string): PRRecord {
  const pr = deps.store.getPR(prId)
  if (!pr) throw new AppError("not_found", "This pull request is no longer in MeatFirewall.")
  return pr
}

export interface History {
  /** recorded: from sessions here. published: from the author. written: worked out by the model. */
  origin: "recorded" | "published" | "written" | "none"
  /** Of written context: what each file's change is for. */
  purposes?: Record<string, string>
  links: Record<string, FileSessionLink[]>
  asks: string
  digest: string
  /** Only where nothing else tells how the change came about. */
  commits?: PRCommit[]
  /** Session ids a brief may cite. */
  sessionIds: string[]
}

/** Missing history is not a failure: a third-party reviewer only has what the author published. */
export async function loadHistory(deps: ReviewDeps, pr: PRRecord, files: PRFile[], details?: PRDetails): Promise<History> {
  const [transcripts, map] = await Promise.all([
    deps.sessions.transcripts(pr).catch((): SessionTranscript[] => []),
    deps.sessions.fileMap(pr, files).catch(() => undefined),
  ])
  const hits = map && Object.keys(map.sessionHits).length ? map.sessionHits : undefined
  const asks = transcripts
    .filter((t) => !hits || (hits[`${t.ref.agent}:${t.ref.sessionId}`] ?? 0) > 0)
    .map((t) => {
      const first = t.messages.filter((m) => m.role === "user").slice(0, 3)
      return `- ${t.ref.agent} ${t.ref.sessionId.slice(0, 8)}: ${first.map((m) => `"${m.text.replace(/\s+/g, " ").slice(0, 400)}"`).join(" → ")}`
    })
    .join("\n")
    .slice(0, 6000)
  const digest = (transcripts.length ? deps.diff.buildDigest(transcripts, hits) : "") || deps.remoteContext.digest(pr.id) || ""
  const alone = transcripts.length === 0 && !digest && lacksContext(deps.store, pr)
  const commits = alone
    ? await Promise.resolve()
        .then(() => deps.github.commits(pr))
        .catch(() => [])
    : undefined
  const expectedKey = details ? writtenKey({ details, files, diffs: {} }) : undefined
  const written = alone ? readWritten(deps.store, pr.id, expectedKey)?.context : undefined
  if (written) {
    const told = renderWritten(written)
    return { origin: "written", purposes: written.files, links: map?.byFile ?? {}, asks: told, digest: told, commits, sessionIds: [] }
  }
  return {
    origin: transcripts.length ? "recorded" : alone ? "none" : "published",
    links: map?.byFile ?? {},
    asks: asks || deps.remoteContext.asks(pr.id)?.slice(0, 6000) || "",
    digest,
    ...(commits ? { commits } : {}),
    sessionIds: transcripts.map((t) => t.ref.sessionId),
  }
}

export function fileHistory(
  deps: ReviewDeps,
  prId: string,
  history: History,
  path: string,
  chunk?: { label: string; lines: string[] },
): string {
  const links = Object.hasOwn(history.links, path) ? history.links[path]! : []
  if (links.length === 0) {
    const imported = deps.remoteContext.fileHistory(prId, path)
    if (imported) return imported
    if (history.origin === "written" || history.origin === "none") {
      const purpose = history.purposes && Object.hasOwn(history.purposes, path) ? history.purposes[path] : undefined
      return purpose ? `What this file's change is for, as worked out by a model: ${purpose}` : "(see the commit messages)"
    }
  }
  return deps.diff.renderFileHistory(path, links, chunk)
}
