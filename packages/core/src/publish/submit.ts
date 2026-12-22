/**
 * submit.review, submit.contextPreview and submit.context: the only code that makes anything
 * public. The head commit is checked right before each write, one publish runs at a time, and
 * a write whose outcome is unknown is never repeated.
 */
import { AppError, toAppError, type Input, type Output, type PRRecord } from "@meatfirewall/shared"
import type { IssueComment } from "../ports.ts"
import { compose, previewHash } from "./build.ts"
import type { PublishDeps } from "./deps.ts"
import { findContextComment } from "./import.ts"
import { planHash, plannedComments, scrubFor } from "./plan.ts"
import { redactText, secretId } from "./secrets.ts"
import { decide, requirePR, sameLogin, snapshot, type Snapshot } from "./snapshot.ts"

/** Failures that happen before anything reaches GitHub, or that GitHub rejected outright. */
function certainlyNotSent(err: AppError): boolean {
  // The GitHub client sets this when the request may have gone through.
  if (err.details?.maybeApplied) return false
  if (["tool_missing", "gh_unauthenticated", "offline", "head_moved", "invalid_input", "invalid_url", "not_found"].includes(err.code)) return true
  const status = err.details?.status
  return typeof status === "number" && status >= 400 && status < 500
}

interface PreviewRecord { signature: string; createdAt: number }
type Attempt = "sending" | "unknown" | "done"
/** Holds the review most recently sent from here, so only a repeat of that one is a duplicate. */
const LAST = "last"

const PREVIEW = "publish:preview"

export function submitter(deps: PublishDeps) {
  const running = new Map<string, { args: string; promise: Promise<unknown> }>()

  /** Two clicks share one run; a different publish waits its turn by being refused. */
  function once<T>(prId: string, args: unknown, run: () => Promise<T>): Promise<T> {
    const key = JSON.stringify(args)
    const current = running.get(prId)
    if (current) {
      if (current.args === key) return current.promise as Promise<T>
      return Promise.reject(new AppError("conflict", "Something is already being published for this PR"))
    }
    const promise = run().finally(() => running.delete(prId))
    running.set(prId, { args: key, promise })
    return promise
  }

  const moved = (head: string) => new AppError("head_moved", "The PR has new commits. Nothing was published; look at what changed first.", { headSha: head })

  async function assertHead(pr: PRRecord, expected: string): Promise<void> {
    const head = await deps.github.headSha(pr)
    if (head !== expected) throw moved(head)
  }

  function record(prId: string, patch: Partial<PRRecord>): void {
    deps.store.updatePR(prId, (pr) => ({ ...pr, ...patch, updatedAt: deps.clock.now() }))
    deps.events?.emit("pr.updated", { prId })
  }

  async function review(input: Input<"submit.review">): Promise<void> {
    const { prId, event, expectedHeadSha } = input
    return once(prId, ["review", event, input.body, input.keepSecrets ?? [], expectedHeadSha, input.planHash], async () => {
      const body = input.body.trim()
      const found = redactText(body, "review body").findings.filter((f) => !input.keepSecrets?.includes(f.id))
      if (found.length) throw new AppError("invalid_input", `The review text holds what looks like a secret (${found.map((f) => `${f.kind}: ${f.preview}`).join(", ")}). Remove it and try again.`)
      if (!body && event !== "APPROVE") throw new AppError("invalid_input", "GitHub needs a text for this review")

      const s = await snapshot(deps, prId)
      const url = s.pr.url
      const { comments } = s.self ? { comments: [] } : plannedComments(deps, s, input.keepSecrets)
      const placed = comments.filter((c) => c.placed).map(({ path, side, line, body }) => ({ path, side, line, body }))
      const key = secretId(JSON.stringify([event, expectedHeadSha, body, ...(placed.length ? [placed] : [])]))
      const before = deps.store.getPublishState(url, key)
      const last = deps.store.getPublishState(url, LAST)
      if (before === "done" && (last === undefined || last === key)) throw new AppError("conflict", "You already posted exactly this review on this commit. Change the summary to post another one.")
      if (before && before !== "done") throw new AppError("conflict", "An earlier attempt may already have posted this review. Check the PR on GitHub; to post another one, change the summary.")

      if (s.headSha !== expectedHeadSha) throw moved(s.headSha)
      if (s.self && event !== "COMMENT") throw new AppError("invalid_input", "GitHub does not let you approve or request changes on your own PR")
      const d = decide(s)
      if (!d.ready) throw new AppError("conflict", `Every file needs a current verdict first (${d.decided} of ${d.total})${d.stale.length ? `. Changed since your verdict: ${d.stale.join(", ")}` : ""}`)
      if (event === "APPROVE" && d.changes.length) throw new AppError("conflict", "You asked for changes, so this cannot be an approval")

      if (planHash(s, d, { event, body, headSha: expectedHeadSha, keepSecrets: input.keepSecrets, comments }) !== input.planHash) {
        throw new AppError("conflict", "This is no longer what you were shown. Nothing was published; look at the review again.")
      }

      await assertHead(s.pr, expectedHeadSha)
      const mark = (state: Attempt | undefined) => {
        deps.store.setPublishState(url, key, state)
        // A request that may have arrived counts as sent.
        if (state === "unknown" || state === "done") deps.store.setPublishState(url, LAST, key)
      }
      // Written first: if the app dies during the request, the outcome counts as unknown.
      mark("sending")
      try {
        // The plan's body is already free of local paths; a body edited since is cleaned here.
        await deps.github.submitReview(s.pr, { event, body: scrubFor(deps, s)(body), commitSha: expectedHeadSha, ...(placed.length ? { comments: placed } : {}) })
      } catch (err) {
        const e = toAppError(err)
        if (certainlyNotSent(e)) {
          mark(undefined)
          throw e
        }
        mark("unknown")
        throw new AppError(e.code, `${e.message}. The review may have been posted: check the PR before trying again.`, e.details)
      }
      mark("done")
      const sentAt = deps.clock.now()
      const sent = new Map(comments.map((c) => [c.id, c]))
      for (const c of deps.store.listLineComments(prId)) if (sent.has(c.id)) deps.store.putLineComment({ ...c, sentAt })
      if (sent.size) deps.events?.emit("comments.changed", { prId })
      record(prId, { submittedReview: { event, at: deps.clock.now(), headSha: expectedHeadSha } })
    })
  }

  async function ownComment(s: Snapshot): Promise<IssueComment | undefined> {
    return findContextComment(await deps.github.comments(s.pr), s.viewer)
  }

  /** `at` fixes the comment's time of writing; without it the previewed one is kept while nothing changes. */
  async function build(prId: string, input: { note?: string; keepSecrets?: string[] }, at?: number) {
    const s = await snapshot(deps, prId)
    if (!s.self || !sameLogin(s.viewer, s.details.author)) throw new AppError("invalid_input", "Only the PR's author can publish its review context")
    const previewed = deps.store.getCache<PreviewRecord>(prId, PREVIEW)?.data
    const existing = await ownComment(s)
    const composed = await compose(deps, s, {
      note: input.note,
      keepSecrets: input.keepSecrets,
      updatesExisting: Boolean(existing),
      createdAt: (signature) => at ?? (previewed?.signature === signature ? previewed.createdAt : deps.clock.now()),
    })
    return { s, existing, ...composed }
  }

  async function contextPreview(input: Input<"submit.contextPreview">): Promise<Output<"submit.contextPreview">> {
    const b = await build(input.prId, input)
    const saved: PreviewRecord = { signature: b.signature, createdAt: b.createdAt }
    deps.store.putCache(input.prId, PREVIEW, saved)
    return b.preview
  }

  async function context(input: Input<"submit.context">): Promise<Output<"submit.context">> {
    const { prId, expectedHeadSha } = input
    return once(prId, ["context", input.note ?? "", input.keepSecrets ?? [], expectedHeadSha, input.previewHash], async () => {
      const createdAt = Number(input.previewHash.split(".")[0])
      const { s, existing, preview } = await build(prId, input, Number.isSafeInteger(createdAt) && createdAt > 0 ? createdAt : undefined)
      if (s.headSha !== expectedHeadSha) throw moved(s.headSha)
      const d = decide(s)
      if (!d.ready) throw new AppError("conflict", "The context is uploaded once you have gone through every file as it is now")
      if (previewHash(createdAt, preview.body) !== input.previewHash) throw new AppError("conflict", "The comment differs from the preview. Open the preview again, then publish.")

      await assertHead(s.pr, expectedHeadSha)
      // One write, never repeated here. A later attempt looks the comment up first, so it updates rather than duplicates.
      let comment: IssueComment
      if (existing && existing.body === preview.body) comment = existing
      else comment = existing ? await deps.github.updateComment(s.pr, existing.id, preview.body) : await deps.github.createComment(s.pr, preview.body)

      const at = deps.clock.now()
      const ref = { id: comment.id, url: comment.url, at, resolved: false }
      record(prId, { contextComment: ref, submittedReview: { event: "CONTEXT", at, headSha: expectedHeadSha } })
      let resolved = true
      try {
        await deps.github.minimizeComment(s.pr, comment.nodeId)
      } catch (err) {
        resolved = false
        deps.logger?.warn("could not resolve the context comment", { prId, code: toAppError(err).code })
      }
      if (resolved) record(prId, { contextComment: { ...ref, resolved: true } })
      return { url: comment.url, resolved, updated: Boolean(existing), chars: preview.body.length }
    })
  }

  async function resolveContext({ prId }: Input<"submit.resolveContext">): Promise<Output<"submit.resolveContext">> {
    return once(prId, ["resolve"], async () => {
      const pr = requirePR(deps, prId)
      const viewer = await deps.github.viewer({ force: true })
      if (!viewer) throw new AppError("gh_unauthenticated", "Sign in with `gh auth login` first")
      const comment = findContextComment(await deps.github.comments(pr), viewer)
      if (!comment) throw new AppError("not_found", "There is no review context comment of yours on this PR")
      let resolved = true
      try {
        await deps.github.minimizeComment(pr, comment.nodeId)
      } catch (err) {
        resolved = false
        deps.logger?.warn("could not resolve the context comment", { prId, code: toAppError(err).code })
      }
      const at = pr.contextComment?.id === comment.id ? pr.contextComment.at : deps.clock.now()
      record(prId, { contextComment: { id: comment.id, url: comment.url, at, resolved } })
      return { url: comment.url, resolved }
    })
  }

  return { submitReview: review, contextPreview, publishContext: context, resolveContext }
}
