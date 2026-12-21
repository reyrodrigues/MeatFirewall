/** WP 5A: publishing reviews and sharing review context. */
import type { Input, Output, PRRecord } from "@meatfirewall/shared"
import type { RemoteContextReader } from "../ports.ts"
import type { PublishDeps, RemoteContextDeps } from "./deps.ts"
import { contextReader, findContextComment, parseContextComment, sameRepoPR, type StoredContext } from "./import.ts"
import { plan } from "./plan.ts"
import { requirePR, sameLogin } from "./snapshot.ts"
import { submitter } from "./submit.ts"

export type { PublishDeps, RemoteContextDeps } from "./deps.ts"

export interface Publisher {
  plan(input: Input<"submit.plan">): Promise<Output<"submit.plan">>
  review(input: Input<"submit.review">): Promise<Output<"submit.review">>
  contextPreview(input: Input<"submit.contextPreview">): Promise<Output<"submit.contextPreview">>
  context(input: Input<"submit.context">): Promise<Output<"submit.context">>
}

export function createPublishService(deps: PublishDeps): Publisher {
  const submit = submitter(deps)
  return { plan: (input) => plan(deps, input), ...submit }
}

export type RemoteContextInfo = NonNullable<Output<"prs.get">["remoteContext"]>

export interface RemoteContextService extends RemoteContextReader {
  /**
   * Downloads the PR author's context comment and stores it. Null when there is none to use,
   * including on your own PR. Throws when GitHub cannot be read, keeping what was stored.
   */
  importContext(prId: string): Promise<RemoteContextInfo | null>
}

export function createRemoteContext(deps: RemoteContextDeps): RemoteContextService {
  async function reusable(pr: PRRecord, context: StoredContext): Promise<number> {
    const [files, diffs] = await Promise.all([deps.github.files(pr), deps.github.diffs(pr)])
    return files.data.filter((file) => {
      const entry = Object.hasOwn(context.files, file.path) ? context.files[file.path]! : undefined
      return Boolean(entry?.severity && entry.title && entry.hash === deps.diff.diffHash(file, deps.diff.fileDiff(file, diffs.data)))
    }).length
  }

  return {
    ...contextReader(deps.store),
    async importContext(prId) {
      const pr = requirePR(deps, prId)
      const [viewer, details] = await Promise.all([deps.github.viewer(), deps.github.details(pr)])
      const author = details.data.author
      if (!author || sameLogin(viewer, author)) return null
      // Only the PR's author: anyone can comment, and a planted context would feed the reviewer false history.
      const comment = findContextComment(await deps.github.comments(pr), author)
      const parsed = comment && parseContextComment(comment.body)
      if (!comment || !parsed || !sameRepoPR(parsed.pr, pr)) {
        deps.store.putRemoteContext(prId, null)
        return null
      }
      const context: StoredContext = { ...parsed, authorChecked: comment.author }
      deps.store.putRemoteContext(prId, { url: comment.url, author: comment.author, updatedAt: comment.updatedAt, context })
      return {
        url: comment.url,
        author: comment.author,
        updatedAt: comment.updatedAt,
        files: Object.keys(context.files).length,
        sessions: context.sessions.length,
        reusedBriefs: await reusable(pr, context),
      }
    },
  }
}
