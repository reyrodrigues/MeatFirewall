/** The PR as it is now, with each file's diff hash, verdict and whether it needs one. */
import { AppError, codeHostOf, type FileState, type PRDetails, type PRFile, type PRRecord, type Verdict } from "@meatfirewall/shared"
import { triage } from "../review/triage.ts"
import { lowTouchReason } from "../server/lowtouch.ts"
import type { PublishDeps } from "./deps.ts"

export interface FileView {
  file: PRFile
  diff: string | undefined
  hash: string
  lowTouch: boolean
  /** Low touch because the model found nothing to review, so perhaps nobody opened it. */
  skipped: boolean
  /** Only when it was given for the current diff. */
  verdict?: Verdict
  stale: boolean
  /** An outdated verdict that asked for changes. */
  staleChange?: boolean
}

export interface Snapshot {
  pr: PRRecord
  details: PRDetails
  headSha: string
  viewer: string
  /** The viewer opened the PR, so the host may not take an approval or a change request. */
  self: boolean
  files: FileView[]
}

export interface Decision {
  /** Files outside low touch. */
  total: number
  decided: number
  approved: string[]
  changes: { path: string; note: string }[]
  stale: string[]
  lowTouch: number
  /** How many of those the model left out. */
  skipped: number
  ready: boolean
}

export function requirePR(deps: Pick<PublishDeps, "store">, prId: string): PRRecord {
  const pr = deps.store.getPR(prId)
  if (!pr) throw new AppError("not_found", `No PR ${prId}`)
  return pr
}

export const sameLogin = (a: string | undefined, b: string | undefined): boolean => Boolean(a && b && a.toLowerCase() === b.toLowerCase())

async function read(deps: PublishDeps, pr: PRRecord): Promise<Omit<Snapshot, "viewer" | "self">> {
  const headSha = await deps.github.headSha(pr)
  const [details, files, diffs] = await Promise.all([
    deps.github.details(pr, { force: true }),
    deps.github.files(pr, { force: true }),
    deps.github.diffs(pr, { force: true }),
  ])
  const old = [details, files, diffs].find((r) => r.stale)
  if (old)
    throw new AppError(
      old.cause?.code ?? "offline",
      `${codeHostOf(pr.url).name} could not be read, so nothing can be published from cached data`,
    )
  if ((await deps.github.headSha(pr)) !== headSha || details.data.headSha !== headSha)
    throw new AppError("head_moved", "The PR changed while it was being read")

  const states = new Map<string, FileState>(deps.store.listFileStates(pr.id).map((s) => [s.path, s]))
  const ranked = triage(deps.store, pr, details.data)
  const patterns = deps.store.getSettings().lowTouchPatterns
  const views = files.data.map((file): FileView => {
    const diff = deps.diff.fileDiff(file, diffs.data)
    const hash = deps.diff.diffHash(file, diff)
    // Only these two excuse a file from a verdict, as in the file list. A stored brief alone never does.
    const byRule = lowTouchReason(file, diff, patterns) !== undefined
    const skipped = !byRule && ranked.skipReason(file, diff, hash) !== undefined
    const lowTouch = byRule || skipped
    const verdict = states.get(file.path)?.verdict
    const current = verdict?.diffHash === hash
    return {
      file,
      diff,
      hash,
      lowTouch,
      skipped,
      verdict: current ? verdict : undefined,
      stale: Boolean(verdict) && !current,
      staleChange: !current && verdict?.verdict === "changes",
    }
  })
  return { pr, details: details.data, headSha, files: views }
}

export async function snapshot(deps: PublishDeps, prId: string): Promise<Snapshot> {
  const pr = requirePR(deps, prId)
  const viewer = await deps.github.viewer({ force: true, pr })
  if (!viewer) throw new AppError("gh_unauthenticated", `Sign in with \`${codeHostOf(pr.url).signIn}\` first`)
  // A push during the reads is ordinary; try once more before giving up.
  const state = await read(deps, pr).catch((err) => {
    if (err instanceof AppError && err.code === "head_moved") return read(deps, pr)
    throw err
  })
  return { ...state, viewer, self: sameLogin(viewer, state.details.author) }
}

export function decide(s: Snapshot): Decision {
  const needed = s.files.filter((f) => !f.lowTouch)
  // A change request on a low-touch file still counts: it must not turn into an approval.
  const changes = s.files
    .filter((f) => f.verdict?.verdict === "changes")
    .map((f) => ({ path: f.file.path, note: f.verdict!.note?.trim() || "needs changes" }))
  const approved = needed.filter((f) => f.verdict?.verdict === "approved").map((f) => f.file.path)
  const decided = needed.filter((f) => f.verdict).length
  // Asking for changes and then seeing the file change settles nothing, low touch or not.
  const open = s.files.filter((f) => f.lowTouch && f.staleChange)
  return {
    total: needed.length,
    decided,
    approved,
    changes,
    stale: [...needed.filter((f) => f.stale), ...open].map((f) => f.file.path),
    lowTouch: s.files.length - needed.length,
    skipped: s.files.filter((f) => f.skipped).length,
    ready: s.files.length > 0 && decided === needed.length && open.length === 0,
  }
}
