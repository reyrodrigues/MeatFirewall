/**
 * What a reviewer's model worked out about a pull request that came without context, posted with their
 * review so that the next reviewer starts from it. Only that: no verdicts, notes, briefs or chat.
 */
import { codeHostOf, type WrittenContext } from "@meatfirewall/shared"
import type { IssueComment, PRKey } from "../ports.ts"
import { lacksContext, readWritten, writtenKey } from "../review/written.ts"
import { compose } from "./build.ts"
import type { PublishDeps } from "./deps.ts"
import { SHARED_MARKER } from "./format.ts"
import { parseContextComment, sameRepoPR } from "./import.ts"
import type { SecretFinding } from "./secrets.ts"
import { sameLogin, type Snapshot } from "./snapshot.ts"

export interface SharedContext {
  key: string
  body: string
  secrets: SecretFinding[]
}

/** Undefined when there is nothing to share: the pull request has real context, or a colleague shared this one. */
export async function sharedContext(deps: PublishDeps, s: Snapshot, keepSecrets?: string[]): Promise<SharedContext | undefined> {
  // GitLab does not say who may be trusted, so nobody could use it there.
  if (s.self || codeHostOf(s.pr.url).kind !== "github" || !lacksContext(deps.store, s.pr)) return undefined
  const key = writtenKey({ details: s.details, files: [], diffs: {} })
  const context = readWritten(deps.store, s.pr.id, key)?.context
  if (!context || context.sharedBy) return undefined
  try {
    const { preview } = await compose(deps, s, {
      inferred: { key, context },
      keepSecrets,
      updatesExisting: false,
      createdAt: () => context.createdAt,
    })
    return { key, body: preview.body, secrets: preview.secrets }
  } catch (err) {
    // The review itself must not wait for this.
    deps.logger?.warn("the context for the next reviewer could not be prepared", {
      prId: s.pr.id,
      error: err instanceof Error ? err.name : "unknown",
    })
    return undefined
  }
}

export const isShared = (c: IssueComment): boolean => c.body.trimStart().startsWith(SHARED_MARKER)

/** Who has a role in the repository or its organization. On a public one anybody can comment, and could plant a false purpose. */
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"])

/** The newest one from a colleague that was worked out from the pull request as it is now. */
export function findShared(
  comments: IssueComment[],
  pr: PRKey,
  key: string,
  author: string,
): { comment: IssueComment; context: WrittenContext } | undefined {
  const found = comments
    .filter((c) => isShared(c) && TRUSTED.has(c.association ?? "") && !sameLogin(c.author, author))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  for (const comment of found) {
    const parsed = parseContextComment(comment.body, SHARED_MARKER)
    if (parsed?.inferred?.key === key && sameRepoPR(parsed.pr, pr)) return { comment, context: parsed.inferred.context }
  }
  return undefined
}
