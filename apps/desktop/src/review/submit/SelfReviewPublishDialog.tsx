import { useEffect, useRef, useState } from "react"
import { toAppError, type ContextPreview, type Output } from "@meatfirewall/shared"
import { openExternal } from "../../app/external.ts"
import { useCore } from "../../bridge"
import { Button, ErrorBanner, Modal, NoticeBanner, flareLogo, isSafeHttpsUrl } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { CommentsSection } from "./CommentsSection"
import { ConflictNotice } from "./ConflictNotice"
import { submitDrafts } from "./drafts"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { describePreviewChanges, isInterrupted, publishOnce, useHeadGuard, type ShownFile } from "./publish"
import { SecretsSection } from "./SecretsSection"
import { formatCharSize } from "./readiness"
import { PreviewDisclosure, UnseenFilesNotice, useSubmitPreview } from "./useSubmitPreview"
import "./submit.css"

export interface SelfReviewPublishDialogProps {
  open: boolean
  prId: string
  /** Head SHA expected when publishing (usually from `submit.plan` or `prView.details.headSha`). */
  expectedHeadSha: string
  /** Files the author flagged, with their notes. They go with the context. */
  flags?: ReadonlyArray<{ path: string; note: string }>
  /** Optional list of unseen files (no diff shown) from `submit.plan`. */
  unseenFiles?: ReadonlyArray<string>
  onClose: () => void
  onPublished?: (result: Output<"submit.context">) => void
  draftStore?: DraftStore
  /** The commit the review window shows. Publishing is refused for any other. */
  shownHeadSha?: string
  /** The files the window shows at that commit, to list what changed if the head moved. */
  shownFiles?: ReadonlyArray<ShownFile>
}

interface PartialFailureState {
  /** What was agreed to. Only exactly this is ever sent again. */
  shown: ContextPreview
  headSha: string
  posted: number
  commentsError: string | null
  note?: string
  keep: string[]
  commentUrl: string
  updated: boolean
  chars: number
  resolved: boolean
  minimizeError: string | null
}

const resultOf = (p: PartialFailureState): Output<"submit.context"> => ({
  url: p.commentUrl,
  resolved: p.resolved,
  updated: p.updated,
  chars: p.chars,
  posted: p.posted,
  ...(p.commentsError ? { commentsError: p.commentsError } : {}),
})

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

/**
 * The author's upload: their first pass and the context behind the PR, for the colleagues who
 * review it next. It approves nothing.
 */
export function SelfReviewPublishDialog({
  open,
  prId,
  expectedHeadSha,
  flags = [],
  unseenFiles = [],
  onClose,
  onPublished,
  draftStore = submitDrafts,
  shownHeadSha,
  shownFiles,
}: SelfReviewPublishDialogProps) {
  const core = useCore()
  const noteRef = useRef<TextFieldHandle>(null)
  const draftKey = `context-note:${prId}`
  const [publishing, setPublishing] = useState(false)
  const [retryingMinimize, setRetryingMinimize] = useState(false)
  const [retryingComments, setRetryingComments] = useState(false)
  const [partial, setPartial] = useState<PartialFailureState | null>(null)
  const busyRef = useRef(false)
  const { headMoved, expected, report } = useHeadGuard(core, prId, open, shownHeadSha, shownFiles)

  const state = useSubmitPreview<ContextPreview>({
    core,
    open,
    prId,
    draftStore,
    draftKey,
    paused: Boolean(partial),
    restartMessage: "MeatFirewall's core restarted, and this comment is different now.",
    fetch: ({ text, keep }) =>
      core.call("submit.contextPreview", {
        prId,
        note: text.trim() || undefined,
        keepSecrets: keep,
      }),
    describeChanges: describePreviewChanges,
    onReset: () => {
      setPartial(null)
    },
  })

  const preview = state.shown?.data ?? null
  const placed = preview?.comments.filter((c) => c.placed).length ?? 0

  useEffect(() => {
    if (open && expectedHeadSha !== expected(expectedHeadSha)) void report(expectedHeadSha)
  }, [open, expectedHeadSha, expected, report])

  const finish = (result: Output<"submit.context">) => {
    noteRef.current?.clear()
    draftStore.remove(draftKey)
    flareLogo()
    onPublished?.(result)
    onClose()
  }

  const handlePublish = async () => {
    if (!state.shown || busyRef.current) return
    const { data: currentPreview, text: shownNote, keep: shownKeep } = state.shown
    const typed = noteRef.current?.getValue() ?? state.text
    if (typed.trim() !== shownNote.trim()) return state.setText(typed)
    const headSha = expected(expectedHeadSha)

    busyRef.current = true
    setPublishing(true)
    state.setError(null)
    state.setConflict(null)
    state.setInterrupted(null)
    const sent = { note: shownNote.trim() || undefined, keep: shownKeep }

    try {
      const result = await publishOnce(core, () =>
        core.call("submit.context", {
          prId,
          note: sent.note,
          keepSecrets: sent.keep,
          expectedHeadSha: headSha,
          previewHash: currentPreview.previewHash,
        }),
      )

      if (!result.resolved || result.commentsError) {
        setPartial({
          ...sent,
          shown: currentPreview,
          headSha,
          posted: result.posted,
          commentsError: result.commentsError ?? null,
          commentUrl: result.url,
          updated: result.updated,
          chars: result.chars,
          resolved: result.resolved,
          minimizeError: result.resolved ? null : "GitHub posted the comment, but minimizing (resolving) it failed.",
        })
        return
      }

      finish(result)
    } catch (err) {
      const appErr = toAppError(err)
      if (isInterrupted(appErr)) state.setInterrupted(appErr.message)
      else if (appErr.code === "conflict") await state.reload(appErr.message, true)
      else if (appErr.code === "head_moved") {
        await report(typeof appErr.details?.headSha === "string" ? appErr.details.headSha : null)
      } else state.setError(appErr.message)
    } finally {
      busyRef.current = false
      setPublishing(false)
    }
  }

  /** Retries ONLY minimizing the already-posted comment: nothing is posted or edited. */
  const handleRetryMinimize = async () => {
    if (!partial) return
    setRetryingMinimize(true)
    state.setError(null)
    try {
      const res = await core.call("submit.resolveContext", { prId })
      const next: PartialFailureState = {
        ...partial,
        commentUrl: res.url,
        resolved: res.resolved,
        minimizeError: res.resolved ? null : "Minimizing the comment still failed. You can try again or resolve it on GitHub.",
      }
      setPartial(next)
      if (next.resolved && !next.commentsError) finish(resultOf(next))
    } catch (err) {
      setPartial((prev) => (prev ? { ...prev, minimizeError: toAppError(err).message } : prev))
    } finally {
      setRetryingMinimize(false)
    }
  }

  /** Uploads again, which leaves the same context as it is and posts only the comments that are missing. */
  const handleRetryComments = async () => {
    if (!partial) return
    setRetryingComments(true)
    try {
      const input = { prId, note: partial.note, keepSecrets: partial.keep }
      const now = await core.call("submit.contextPreview", input)
      if (now.body !== partial.shown.body || JSON.stringify(now.comments) !== JSON.stringify(partial.shown.comments)) {
        return setPartial({
          ...partial,
          commentsError: "Something changed since you agreed to this. Close this and upload again to see it first.",
        })
      }
      const result = await publishOnce(core, () =>
        core.call("submit.context", { ...input, expectedHeadSha: partial.headSha, previewHash: now.previewHash }),
      )
      const next: PartialFailureState = {
        ...partial,
        resolved: result.resolved,
        posted: result.posted,
        commentsError: result.commentsError ?? null,
        minimizeError: result.resolved ? null : "Minimizing the comment still failed. You can try again or resolve it on GitHub.",
      }
      setPartial(next)
      if (next.resolved && !next.commentsError) finish(resultOf(next))
    } catch (err) {
      setPartial((prev) => (prev ? { ...prev, commentsError: toAppError(err).message } : prev))
    } finally {
      setRetryingComments(false)
    }
  }

  const busy = publishing || retryingMinimize || retryingComments
  const close = () => {
    if (!busyRef.current) onClose()
  }

  return (
    <Modal
      open={open}
      onClose={close}
      showCloseButton={!publishing}
      size="wide"
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      title={partial ? "Uploaded, but not finished" : "Upload context for your colleagues"}
      description={
        partial
          ? "A later step failed. Retrying posts nothing twice."
          : `${preview?.updatesExisting ? "This updates your earlier comment on the pull request" : "This posts one comment on the pull request, already resolved"}${placed ? `, and ${count(placed, "comment")} on ${placed === 1 ? "its line" : "their lines"}` : ""}. Anyone who can see the pull request can read the prompts and code in it.`
      }
      footer={
        partial ? (
          <div className="mf-submit-foot">
            <span className="mf-submit-foot__spacer" />
            <Button
              variant="primary"
              size="lg"
              disabled={busy}
              onClick={() => {
                onPublished?.(resultOf(partial))
                onClose()
              }}
            >
              Done
            </Button>
          </div>
        ) : (
          <div className="mf-submit-foot">
            <Button variant="secondary" size="lg" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <span className="mf-submit-foot__spacer" />
            <Button
              variant="primary"
              size="lg"
              data-voice="publish"
              disabled={busy || state.loading || state.outOfDate || Boolean(headMoved)}
              onClick={() => void handlePublish()}
            >
              {publishing ? "Uploading…" : preview?.updatesExisting ? "Update context" : "Upload context"}
            </Button>
          </div>
        )
      }
    >
      <div className="mf-submit-body">
        {partial ? (
          <div className="mf-partial-stack" data-testid="partial-failure-recovery">
            <NoticeBanner variant="good" title="Context comment posted to GitHub">
              {isSafeHttpsUrl(partial.commentUrl) ? (
                <>
                  Your comment is live at{" "}
                  <a
                    className="mf-link mono"
                    href={partial.commentUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault()
                      openExternal(partial.commentUrl)
                    }}
                  >
                    {partial.commentUrl}
                  </a>
                  .
                </>
              ) : (
                "Your comment was posted to GitHub."
              )}
            </NoticeBanner>

            {partial.commentsError && (
              <ErrorBanner
                title="Your comments are not on their lines"
                message={`${partial.commentsError} Your colleagues still get them with the context.`}
                retryLabel={retryingComments ? "Retrying…" : "Retry posting comments"}
                onRetry={!busy ? () => void handleRetryComments() : undefined}
              />
            )}

            {!partial.resolved && (
              <ErrorBanner
                title="Resolving comment failed"
                message={partial.minimizeError ?? "Could not minimize the context comment on GitHub."}
                retryLabel={retryingMinimize ? "Retrying…" : "Retry resolving comment"}
                onRetry={!busy ? () => void handleRetryMinimize() : undefined}
              />
            )}
          </div>
        ) : (
          <>
            {headMoved && <HeadMovedNotice {...headMoved} />}
            {state.interrupted && <ErrorBanner message={state.interrupted} />}
            {state.conflict && <ConflictNotice {...state.conflict} />}
            {state.error && (
              <ErrorBanner
                message={state.error}
                onRetry={!busy ? () => void state.load() : undefined}
                onDismiss={() => state.setError(null)}
              />
            )}

            {state.loading && !preview && <div className="mf-submit-section__desc">Preparing the comment…</div>}

            {preview && (
              <>
                {flags.length > 0 && (
                  <section className="mf-submit-section" aria-label="Flagged files">
                    <div className="mf-submit-section__head">
                      <span>Flagged for your colleagues ({flags.length})</span>
                    </div>
                    {flags.map((item) => (
                      <div key={item.path} className="mf-change-item">
                        <span className="mf-change-item__path">{item.path}</span>
                        <span className="mf-change-item__note">{item.note || "(No note)"}</span>
                      </div>
                    ))}
                  </section>
                )}
                <CommentsSection comments={preview.comments} elsewhere="Goes with the context only, not on the line." />
                <div className="mf-note-box">
                  <div className="mf-note-box__label">A note to go on top (optional)</div>
                  <TextField
                    ref={noteRef}
                    draftKey={draftKey}
                    store={draftStore}
                    className="mf-note-box__field"
                    placeholder="What should your colleagues know first?"
                    aria-label="Context publish summary"
                    disabled={busy}
                    rows={2}
                    maxHeight={120}
                    onValueChange={state.setText}
                  />
                </div>

                <dl className="mf-contents" aria-label="What goes with it">
                  <div>
                    <dt>Agent sessions</dt>
                    <dd>
                      {count(preview.counts.sessions, "session")} with {count(preview.counts.prompts, "prompt")}
                    </dd>
                  </div>
                  {preview.inferred && (
                    <div>
                      <dt>What it is for</dt>
                      <dd>worked out by your model, and marked as such</dd>
                    </div>
                  )}
                  <div>
                    <dt>Briefs</dt>
                    <dd>{count(preview.counts.briefs, "file")}</dd>
                  </div>
                  <div>
                    <dt>Edits</dt>
                    <dd>{count(preview.counts.edits, "edit")}, each with its reason</dd>
                  </div>
                  <div>
                    <dt>Your decisions</dt>
                    <dd>{count(preview.counts.verdicts, "file")}</dd>
                  </div>
                  {preview.counts.qa > 0 && (
                    <div>
                      <dt>Your questions</dt>
                      <dd>{preview.counts.qa}, with the answers</dd>
                    </div>
                  )}
                </dl>

                {preview.dropped.length > 0 && (
                  <NoticeBanner variant="warn" title="Left out to fit GitHub's comment limit">
                    <ul className="mf-list-compact" style={{ marginTop: 4 }}>
                      {preview.dropped.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </NoticeBanner>
                )}

                <UnseenFilesNotice files={unseenFiles} variant="banner" />

                <SecretsSection
                  secrets={preview.secrets}
                  keepSecrets={state.keepSecrets}
                  onToggleKeep={state.handleToggleKeepSecret}
                  disabled={busy || state.loading}
                />

                <PreviewDisclosure
                  label={`The exact comment, ${formatCharSize(preview.chars)}`}
                  outOfDate={state.outOfDate}
                  expanded={state.previewExpanded}
                  onToggle={() => state.setPreviewExpanded((v) => !v)}
                  body={preview.body}
                  testId="context-preview-body"
                />
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
