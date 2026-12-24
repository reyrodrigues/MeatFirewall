/** WP 5A: publishing reviews and sharing review context. */
import type { Output, PRDetails, PRRecord } from "@meatfirewall/shared"
import type { IssueComment, RemoteContextReader } from "../ports.ts"
import type { PublishService } from "../server/services.ts"
import type { PublishDeps, RemoteContextDeps } from "./deps.ts"
import type { ReviewContext } from "./format.ts"
import { findShared } from "./shared.ts"
import { readWritten, saveWritten, writtenKey } from "../review/written.ts"
import { contextReader, findContextComment, parseContextComment, sameRepoPR } from "./import.ts"
import { plan } from "./plan.ts"
import { requirePR, sameLogin } from "./snapshot.ts"
import { stepRanges } from "./steps.ts"
import { submitter } from "./submit.ts"

export type { PublishDeps, RemoteContextDeps } from "./deps.ts"

export function createPublishService(deps: PublishDeps): PublishService {
  return { plan: (input) => plan(deps, input), ...submitter(deps) }
}

export type RemoteContextInfo = NonNullable<Output<"prs.get">["remoteContext"]>

export interface RemoteContextService extends RemoteContextReader {
  /**
   * Downloads the PR author's context comment and stores it. Null when there is none to use,
   * including on your own PR. Then what a colleague's model worked out is taken, if they shared it. Throws when the host cannot be read, keeping what was stored.
   */
  importContext(prId: string): Promise<RemoteContextInfo | null>
}

export function createRemoteContext(deps: RemoteContextDeps): RemoteContextService {
  /**
   * Counts the briefs that match today's diffs. Plugin comments number their steps by hunk;
   * the reader has no diff, so those are turned into line ranges here, while we do.
   */
  async function reusable(pr: PRRecord, context: ReviewContext): Promise<number> {
    const [files, diffs] = await Promise.all([deps.github.files(pr), deps.github.diffs(pr)])
    let count = 0
    for (const file of files.data) {
      const entry = Object.hasOwn(context.files, file.path) ? context.files[file.path]! : undefined
      if (!entry?.severity || !entry.title) continue
      const diff = deps.diff.fileDiff(file, diffs.data)
      if (entry.hash !== deps.diff.diffHash(file, diff)) continue
      count++
      if (entry.stepsV2?.length || !entry.steps?.length) continue
      const ranges = stepRanges(deps.diff, file, diff)
      entry.stepsV2 = entry.steps.flatMap((step) => {
        const rows = (ranges[step.index] ?? []).filter(([from, to]) => to > from).map(([from, to]): [number, number] => [from, to - 1])
        return rows.length ? [{ title: `Change ${step.index + 1}`, note: step.note, rows }] : []
      })
    }
    return count
  }

  const reader = contextReader(deps.store)

  /** What a colleague's model worked out saves asking again. What was worked out here stays. */
  function adopt(pr: PRRecord, details: PRDetails, comments: IssueComment[]): void {
    const key = writtenKey({ details, files: [], diffs: {} })
    if (pr.sessions.length || readWritten(deps.store, pr.id, key)) return
    const found = findShared(comments, pr, key, details.author)
    if (!found) return
    saveWritten(deps.store, pr.id, key, { ...found.context, sharedBy: found.comment.author })
    deps.events?.emit("pr.updated", { prId: pr.id })
  }

  return {
    brief: reader.brief,
    fileHistory: reader.fileHistory,
    digest: reader.digest,
    asks: reader.asks,
    forReviewer: reader.forReviewer,
    async importContext(prId) {
      const pr = requirePR(deps, prId)
      const [viewer, details] = await Promise.all([deps.github.viewer({ pr }), deps.github.details(pr)])
      const author = details.data.author
      if (!author || sameLogin(viewer, author)) return null
      // Only the PR's author: anyone can comment, and a planted context would feed the reviewer false history.
      const comments = await deps.github.comments(pr)
      const comment = findContextComment(comments, author)
      const parsed = comment && parseContextComment(comment.body)
      if (!comment || !parsed || !sameRepoPR(parsed.pr, pr)) {
        deps.store.putRemoteContext(prId, null)
        reader.invalidate(prId)
        adopt(pr, details.data, comments)
        return null
      }
      const context: ReviewContext = parsed
      const reusedBriefs = await reusable(pr, context)
      deps.store.putRemoteContext(prId, { url: comment.url, author: comment.author, updatedAt: comment.updatedAt, context })
      reader.invalidate(prId)
      return {
        url: comment.url,
        author: comment.author,
        updatedAt: comment.updatedAt,
        files: Object.keys(context.files).length,
        sessions: context.sessions.length,
        reusedBriefs,
      }
    },
  }
}
