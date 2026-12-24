import { useEffect, useRef, useState } from "react"
import { toAppError, type ReviewEvent, type SubmitPlan } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Button, ErrorBanner, Modal, NoticeBanner, flareLogo } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { CommentsSection } from "./CommentsSection"
import { ConflictNotice } from "./ConflictNotice"
import { submitDrafts } from "./drafts"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { describePlanChanges, isInterrupted, publishOnce, useHeadGuard, type ShownFile } from "./publish"
import { SecretsSection } from "./SecretsSection"
import { PreviewDisclosure, UnseenFilesNotice, useSubmitPreview } from "./useSubmitPreview"
import "./submit.css"

export interface NormalSubmitDialogProps {
  open: boolean
  prId: string
  onClose: () => void
  onPublished?: (result: { event: ReviewEvent; headSha: string }) => void
  draftStore?: DraftStore
  /** The commit the review window shows. Publishing is refused for any other. */
  shownHeadSha?: string
  /** The files the window shows at that commit, to list what changed if the head moved. */
  shownFiles?: ReadonlyArray<ShownFile>
}

function eventLabel(event: SubmitPlan["event"]): string {
  switch (event) {
    case "APPROVE":
      return "Approve pull request"
    case "REQUEST_CHANGES":
      return "Request changes"
    case "COMMENT":
      return "Post review comment"
    case "CONTEXT":
      return "Publish review context"
  }
}

/**
 * Normal review submit dialog (§5.4, §7.2, CONTRACT fd3ae9d).
 * Lists change-request notes, unseen files, and secret scan findings (redacted by default)
 * before anything is sent. Only the plan on screen is ever sent; when it no longer
 * holds, the new one is shown and publishing takes another click.
 */
export function NormalSubmitDialog({
  open,
  prId,
  onClose,
  onPublished,
  draftStore = submitDrafts,
  shownHeadSha,
  shownFiles,
}: NormalSubmitDialogProps) {
  const core = useCore()
  const summaryRef = useRef<TextFieldHandle>(null)
  const draftKey = `submit-summary:${prId}`
  const [submitting, setSubmitting] = useState(false)
  const [contextExpanded, setContextExpanded] = useState(false)
  /** The review is posted, but the context for the next reviewer is not, or its host did not take all of it as asked. */
  const [unshared, setUnshared] = useState<{ message: string; title: string; event: ReviewEvent; headSha: string } | null>(null)
  const busy = useRef(false)
  const { headMoved, expected, report } = useHeadGuard(core, prId, open, shownHeadSha, shownFiles)

  const state = useSubmitPreview<SubmitPlan>({
    core,
    open,
    prId,
    draftStore,
    draftKey,
    paused: Boolean(unshared),
    onReset: () => {
      setUnshared(null)
      setContextExpanded(false)
    },
    restartMessage: "MeatFirewall's core restarted, and this review is different now.",
    fetch: ({ text, keep }) =>
      core.call("submit.plan", {
        prId,
        summary: text.trim() ? text : undefined,
        keepSecrets: keep,
      }),
    describeChanges: (before, after) => ({ changes: describePlanChanges(before, after) }),
  })

  const plan = state.shown?.data ?? null

  const planHead = plan?.headSha
  const { load } = state
  useEffect(() => {
    if (!planHead || planHead === expected(planHead)) return
    void report(planHead).then(() => load())
  }, [planHead, expected, report, load])

  const handlePublish = async () => {
    if (!state.shown || busy.current) return
    const { data: currentPlan, text: shownSummary, keep: shownKeep } = state.shown
    const typed = summaryRef.current?.getValue() ?? state.text
    if (typed.trim() !== shownSummary.trim()) return state.setText(typed)
    if (!currentPlan.ready || currentPlan.stale.length > 0 || currentPlan.headSha !== expected(currentPlan.headSha)) return

    busy.current = true
    setSubmitting(true)
    state.setError(null)
    state.setConflict(null)
    state.setInterrupted(null)
    const event: ReviewEvent = currentPlan.event === "CONTEXT" ? "COMMENT" : currentPlan.event
    try {
      const sent = await publishOnce(core, () =>
        core.call("submit.review", {
          prId,
          event,
          body: currentPlan.body,
          keepSecrets: shownKeep,
          expectedHeadSha: currentPlan.headSha,
          planHash: currentPlan.planHash,
        }),
      )
      summaryRef.current?.clear()
      draftStore.remove(draftKey)
      flareLogo()
      const left = [sent.notice, sent.contextError].filter(Boolean).join(" ")
      if (left)
        return setUnshared({
          message: sent.contextError ? `${left}${/[.!?]$/.test(left) ? "" : "."} Your review itself is on the pull request.` : left,
          title: sent.contextError ? "The next reviewer does not get this context" : "Your review is posted, with one difference",
          event,
          headSha: currentPlan.headSha,
        })
      onPublished?.({ event, headSha: currentPlan.headSha })
      onClose()
    } catch (err) {
      const appErr = toAppError(err)
      if (isInterrupted(appErr)) state.setInterrupted(appErr.message)
      else if (appErr.code === "head_moved") {
        await report(typeof appErr.details?.headSha === "string" ? appErr.details.headSha : null)
        await state.load()
      } else if (appErr.code === "conflict") await state.reload(appErr.message, true)
      else state.setError(appErr.message)
    } finally {
      busy.current = false
      setSubmitting(false)
    }
  }

  const canPublish = Boolean(
    plan && plan.ready && plan.stale.length === 0 && !state.outOfDate && !state.loading && !submitting && !headMoved,
  )
  const close = () => {
    if (busy.current) return
    if (unshared) onPublished?.({ event: unshared.event, headSha: unshared.headSha })
    onClose()
  }

  if (unshared) {
    return (
      <Modal
        open={open}
        onClose={close}
        title="Review published"
        footer={
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        }
      >
        <ErrorBanner title={unshared.title} message={unshared.message} />
      </Modal>
    )
  }

  return (
    <Modal
      open={open}
      onClose={close}
      showCloseButton={!submitting}
      size="wide"
      closeOnBackdrop={!submitting}
      closeOnEscape={!submitting}
      title={plan ? eventLabel(plan.event) : "Preparing review…"}
      description={
        plan
          ? `You approved ${plan.approved.length} of ${plan.total} files${plan.changes.length ? ` and asked for changes in ${plan.changes.length}` : ""}. Nothing is posted until you publish.`
          : undefined
      }
      footer={
        <div className="mf-submit-foot">
          <Button variant="secondary" size="lg" disabled={submitting} onClick={close}>
            Cancel
          </Button>
          <span className="mf-submit-foot__spacer" />
          <Button
            variant={plan?.event === "REQUEST_CHANGES" ? "danger" : "primary"}
            size="lg"
            data-voice="publish"
            disabled={!canPublish}
            onClick={() => void handlePublish()}
          >
            {submitting
              ? "Publishing…"
              : plan?.event === "REQUEST_CHANGES"
                ? "Publish change requests"
                : plan?.event === "COMMENT"
                  ? "Publish comment review"
                  : "Publish approval"}
          </Button>
        </div>
      }
    >
      <div className="mf-submit-body">
        {headMoved && <HeadMovedNotice {...headMoved} />}
        {state.interrupted && <ErrorBanner message={state.interrupted} />}
        {state.conflict && <ConflictNotice {...state.conflict} />}
        {state.error && (
          <ErrorBanner
            message={state.error}
            onRetry={!submitting ? () => void state.load() : undefined}
            onDismiss={() => state.setError(null)}
          />
        )}

        {state.loading && !plan && <div className="mf-submit-section__desc">Preparing review summary…</div>}

        {plan && (
          <>
            {!plan.ready && (
              <NoticeBanner variant="warn" title="Review is not complete">
                You have decided on {plan.decided} of {plan.total} files.
              </NoticeBanner>
            )}

            {plan.stale.length > 0 && (
              <NoticeBanner variant="warn" title="Changed since you decided">
                Read these again before publishing:
                <ul className="mf-list-compact" style={{ marginTop: 4 }}>
                  {plan.stale.map((path) => (
                    <li key={path} className="mono">
                      {path}
                    </li>
                  ))}
                </ul>
              </NoticeBanner>
            )}

            {plan.changes.length > 0 && (
              <section className="mf-submit-section" aria-label="Change requests">
                <div className="mf-submit-section__head">
                  <span>Change requests ({plan.changes.length})</span>
                </div>
                {plan.changes.map((item) => (
                  <div key={item.path} className="mf-change-item">
                    <span className="mf-change-item__path">{item.path}</span>
                    <span className="mf-change-item__note">{item.note || "(No note)"}</span>
                  </div>
                ))}
              </section>
            )}

            <CommentsSection comments={plan.comments} elsewhere="Goes into the review text, not on the line." />

            <UnseenFilesNotice files={plan.unseen} variant="section" />

            <SecretsSection
              secrets={plan.secrets}
              keepSecrets={state.keepSecrets}
              onToggleKeep={state.handleToggleKeepSecret}
              disabled={submitting || state.loading}
            />

            <div className="mf-note-box">
              <div className="mf-note-box__label">Summary (optional)</div>
              <TextField
                ref={summaryRef}
                draftKey={draftKey}
                store={draftStore}
                className="mf-note-box__field"
                placeholder={plan.summary || "Add an optional overall summary for this review…"}
                aria-label="Review summary"
                disabled={submitting}
                rows={2}
                maxHeight={120}
                onValueChange={state.setText}
              />
            </div>

            <PreviewDisclosure
              label="The exact review text"
              outOfDate={state.outOfDate}
              expanded={state.previewExpanded}
              onToggle={() => state.setPreviewExpanded((v) => !v)}
              body={plan.body}
              testId="normal-review-preview"
            />

            {plan.sharedContext && (
              <section className="mf-submit-section" aria-label="Context for the next reviewer">
                <div className="mf-submit-section__head">
                  <span>Context for the next reviewer</span>
                </div>
                <p className="mf-submit-section__desc">
                  This pull request came without context, so what your model worked out goes along as one comment, already resolved. Your
                  notes and chat are not in it.
                </p>
                <PreviewDisclosure
                  label="The exact comment"
                  outOfDate={state.outOfDate}
                  expanded={contextExpanded}
                  onToggle={() => setContextExpanded((v) => !v)}
                  body={plan.sharedContext.body}
                  testId="shared-context-preview"
                />
              </section>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
