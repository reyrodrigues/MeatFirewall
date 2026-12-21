/**
 * submit.review, submit.contextPreview and submit.context: the only code that makes anything
 * public. The head commit is checked right before each write, one publish runs at a time, and
 * a write whose outcome is unknown is never repeated.
 */
import { AppError, toAppError, type Input, type Output, type PRRecord } from "@meatfirewall/shared"
import type { IssueComment } from "../ports.ts"
import { compose } from "./build.ts"
import type { PublishDeps } from "./deps.ts"
import { findContextComment } from "./import.ts"
import { scrubFor } from "./plan.ts"
import { redactText, secretId } from "./secrets.ts"
import { decide, sameLogin, snapshot, type Snapshot } from "./snapshot.ts"

/** Failures that happen before anything reaches GitHub, or that GitHub rejected outright. */
function certainlyNotSent(err: AppError): boolean {
  // The GitHub client sets this when the request may have gone through.
  if (err.details?.maybeApplied) return false
  if (["tool_missing", "gh_unauthenticated", "offline", "head_moved", "invalid_input", "invalid_url", "not_found"].includes(err.code)) return true
  const status = err.details?.status
  return typeof status === "number" && status >= 400 && status < 500
}

interface PreviewRecord { signature: string; createdAt: number; bodyHash: string; findings: string[] }
type ReviewLog = Record<string, "sending" | "unknown" | "done">

const PREVIEW = "publish:preview"
const REVIEWS = "publish:reviews"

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
    return once(prId, ["review", event, input.body, input.keepSecrets ?? [], expectedHeadSha], async () => {
      const body = input.body.trim()
      const found = redactText(body, "review body").findings.filter((f) => !input.keepSecrets?.includes(f.id))
      if (found.length) throw new AppError("invalid_input", `The review text holds what looks like a secret (${found.map((f) => `${f.kind}: ${f.preview}`).join(", ")}). Remove it and try again.`)
      if (!body && event !== "APPROVE") throw new AppError("invalid_input", "GitHub needs a text for this review")

      const s = await snapshot(deps, prId)
      const log = (): ReviewLog => deps.store.getCache<ReviewLog>(prId, REVIEWS)?.data ?? {}
      const key = secretId(JSON.stringify([event, expectedHeadSha, body]))
      const before = log()[key]
      if (before === "done") return
      if (before) throw new AppError("conflict", "An earlier attempt may already have posted this review. Check the PR on GitHub; to post another one, change the summary.")

      if (s.headSha !== expectedHeadSha) throw moved(s.headSha)
      if (s.self && event !== "COMMENT") throw new AppError("invalid_input", "GitHub does not let you approve or request changes on your own PR")
      const d = decide(s)
      if (!d.ready) throw new AppError("conflict", `Every file needs a current verdict first (${d.decided} of ${d.total})`)
      if (event === "APPROVE" && d.changes.length) throw new AppError("conflict", "You asked for changes, so this cannot be an approval")

      await assertHead(s.pr, expectedHeadSha)
      const mark = (state: ReviewLog[string] | undefined) => {
        const next = log()
        if (state) next[key] = state
        else delete next[key]
        deps.store.putCache(prId, REVIEWS, next)
      }
      // Written first: if the app dies during the request, the outcome counts as unknown.
      mark("sending")
      try {
        // The plan's body is already free of local paths; a body edited since is cleaned here.
        await deps.github.submitReview(s.pr, { event, body: scrubFor(deps, s)(body), commitSha: expectedHeadSha })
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
      record(prId, { submittedReview: { event, at: deps.clock.now(), headSha: expectedHeadSha } })
    })
  }

  async function ownComment(s: Snapshot): Promise<IssueComment | undefined> {
    return findContextComment(await deps.github.comments(s.pr), s.viewer)
  }

  async function build(prId: string, input: { note?: string; keepSecrets?: string[] }) {
    const s = await snapshot(deps, prId)
    if (!s.self || !sameLogin(s.viewer, s.details.author)) throw new AppError("invalid_input", "Only the PR's author can publish its review context")
    const previewed = deps.store.getCache<PreviewRecord>(prId, PREVIEW)?.data
    const existing = await ownComment(s)
    const composed = await compose(deps, s, {
      note: input.note,
      keepSecrets: input.keepSecrets,
      updatesExisting: Boolean(existing),
      createdAt: (signature) => (previewed?.signature === signature ? previewed.createdAt : deps.clock.now()),
    })
    return { s, previewed, existing, ...composed }
  }

  async function contextPreview(input: Input<"submit.contextPreview">): Promise<Output<"submit.contextPreview">> {
    const b = await build(input.prId, input)
    const saved: PreviewRecord = { signature: b.signature, createdAt: b.createdAt, bodyHash: secretId(b.preview.body), findings: b.preview.secrets.map((f) => f.id) }
    deps.store.putCache(input.prId, PREVIEW, saved)
    return b.preview
  }

  async function context(input: Input<"submit.context">): Promise<Output<"submit.context">> {
    const { prId, expectedHeadSha } = input
    return once(prId, ["context", input.note ?? "", input.keepSecrets ?? [], expectedHeadSha], async () => {
      const { s, previewed, existing, preview } = await build(prId, input)
      if (s.headSha !== expectedHeadSha) throw moved(s.headSha)
      const d = decide(s)
      if (!d.ready || d.changes.length) throw new AppError("conflict", "The context is published once every file is approved for its current diff")
      const unseen = preview.secrets.filter((f) => !previewed?.findings.includes(f.id))
      if (unseen.length) throw new AppError("conflict", `Publishing stopped: ${unseen.length} possible secret${unseen.length === 1 ? " was" : "s were"} not in the preview. Open the preview again.`)
      if (previewed?.bodyHash !== secretId(preview.body)) throw new AppError("conflict", "The comment differs from the preview. Open the preview again, then publish.")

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
        await deps.github.minimizeComment(comment.nodeId)
      } catch (err) {
        resolved = false
        deps.logger?.warn("could not resolve the context comment", { prId, code: toAppError(err).code })
      }
      if (resolved) record(prId, { contextComment: { ...ref, resolved: true } })
      return { url: comment.url, resolved, updated: Boolean(existing), chars: preview.body.length }
    })
  }

  return { submitReview: review, contextPreview, publishContext: context }
}
