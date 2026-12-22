import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type Output, type ReviewEvent, type SubmitPlan } from "@meatfirewall/shared"
import { onCoreRestarted, useCore } from "../../bridge"
import { Badge, Button, ErrorBanner, Modal, NoticeBanner, cx } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { ConflictNotice, type Conflict } from "./ConflictNotice"
import { submitDrafts } from "./drafts"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { describePlanChanges, isInterrupted, publishOnce, useHeadGuard, type ShownFile } from "./publish"
import { SecretsSection } from "./SecretsSection"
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

function eventBadgeVariant(event: SubmitPlan["event"]): "green" | "red" | "blue" | "amber" {
  switch (event) {
    case "APPROVE":
      return "green"
    case "REQUEST_CHANGES":
      return "red"
    case "COMMENT":
      return "blue"
    case "CONTEXT":
      return "amber"
  }
}

/** How long typing must pause before the plan is made again. */
const REPLAN_MS = 350

/** A plan together with what it was made from: `planHash` stands for exactly these. */
interface Shown {
  plan: SubmitPlan
  summary: string
  keep: string[]
}

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((id) => b.includes(id))

/**
 * Normal review submit dialog (§5.4, §7.2, CONTRACT fd3ae9d).
 * Lists change-request notes, unseen files, and secret scan findings (redacted by default)
 * before anything is sent to GitHub. Only the plan on screen is ever sent; when it no longer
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
  const [shown, setShown] = useState<Shown | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [interrupted, setInterrupted] = useState<string | null>(null)
  const [keepSecrets, setKeepSecrets] = useState<string[]>([])
  const [summary, setSummary] = useState("")
  const [showBodyPreview, setShowBodyPreview] = useState(false)
  const shownRef = useRef<Shown | null>(null)
  shownRef.current = shown
  const wanted = useRef({ summary, keep: keepSecrets })
  wanted.current = { summary, keep: keepSecrets }
  const requestSeq = useRef(0)
  const busy = useRef(false)
  const { headMoved, expected, report } = useHeadGuard(core, prId, open, shownHeadSha, shownFiles)

  const loadPlan = useCallback(
    async (next: { summary: string; keep: string[] } = wanted.current) => {
      const seq = ++requestSeq.current
      setLoading(true)
      setError(null)
      try {
        const plan = await core.call("submit.plan", {
          prId,
          summary: next.summary.trim() ? next.summary : undefined,
          keepSecrets: next.keep,
        })
        if (seq !== requestSeq.current) return null
        setShown({ plan, summary: next.summary, keep: next.keep })
        return plan
      } catch (err) {
        if (seq === requestSeq.current) setError(toAppError(err).message)
        return null
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    },
    [core, prId],
  )

  /** Loads again and, when the answer differs from what was on screen, says how. */
  const reload = useCallback(
    async (message: string, always: boolean) => {
      const before = shownRef.current?.plan
      const after = await loadPlan()
      const changes = before && after ? describePlanChanges(before, after) : []
      if (always || changes.length) setConflict({ message, changes })
      if (changes.length) setShowBodyPreview(true)
    },
    [loadPlan],
  )

  useEffect(() => {
    if (!open) return
    const draft = draftStore.get(draftKey) ?? ""
    setShown(null)
    setError(null)
    setConflict(null)
    setInterrupted(null)
    setKeepSecrets([])
    setSummary(draft)
    setShowBodyPreview(false)
    void loadPlan({ summary: draft, keep: [] })
  }, [open, prId])

  // Make the plan again shortly after typing stops.
  useEffect(() => {
    if (!open || !shown || summary.trim() === shown.summary.trim()) return
    const timer = setTimeout(() => void loadPlan(), REPLAN_MS)
    return () => clearTimeout(timer)
  }, [open, summary, shown, loadPlan])

  useEffect(() => {
    if (!open) return
    return onCoreRestarted(core, () => void reload("MeatFirewall's core restarted, and this review is different now.", false))
  }, [core, open, reload])

  useEffect(() => {
    if (!shown || shown.plan.headSha === expected(shown.plan.headSha)) return
    void report(shown.plan.headSha).then(() => loadPlan())
  }, [shown?.plan.headSha, expected, report, loadPlan])

  const plan = shown?.plan ?? null
  const outOfDate = !shown || summary.trim() !== shown.summary.trim() || !sameIds(keepSecrets, shown.keep)

  const handleToggleKeepSecret = (secretId: string, keep: boolean) => {
    const next = keep ? [...new Set([...keepSecrets, secretId])] : keepSecrets.filter((id) => id !== secretId)
    setKeepSecrets(next)
    void loadPlan({ summary: wanted.current.summary, keep: next })
  }

  const handlePublish = async () => {
    if (!shown || busy.current) return
    const { plan } = shown
    const typed = summaryRef.current?.getValue() ?? summary
    if (typed.trim() !== shown.summary.trim()) return setSummary(typed)
    if (!plan.ready || plan.stale.length > 0 || plan.headSha !== expected(plan.headSha)) return

    busy.current = true
    setSubmitting(true)
    setError(null)
    setConflict(null)
    setInterrupted(null)
    const event: ReviewEvent = plan.event === "CONTEXT" ? "COMMENT" : plan.event
    try {
      await publishOnce(core, () =>
        core.call("submit.review", {
          prId,
          event,
          body: plan.body,
          keepSecrets: shown.keep,
          expectedHeadSha: plan.headSha,
          planHash: plan.planHash,
        }),
      )
      summaryRef.current?.clear()
      draftStore.remove(draftKey)
      onPublished?.({ event, headSha: plan.headSha })
      onClose()
    } catch (err) {
      const appErr = toAppError(err)
      if (isInterrupted(appErr)) setInterrupted(appErr.message)
      else if (appErr.code === "head_moved") {
        await report(typeof appErr.details?.headSha === "string" ? appErr.details.headSha : null)
        await loadPlan()
      } else if (appErr.code === "conflict") await reload(appErr.message, true)
      else setError(appErr.message)
    } finally {
      busy.current = false
      setSubmitting(false)
    }
  }

  const canPublish = Boolean(plan && plan.ready && plan.stale.length === 0 && !outOfDate && !loading && !submitting && !headMoved)
  const close = () => {
    if (!busy.current) onClose()
  }

  return (
    <Modal
      open={open}
      onClose={close}
      showCloseButton={!submitting}
      size="wide"
      closeOnBackdrop={!submitting}
      closeOnEscape={!submitting}
      eyebrow={
        <span className="mf-submit-eyebrow">
          <span>Submit review</span>
          {plan && (
            <Badge variant={eventBadgeVariant(plan.event)}>
              {plan.event === "REQUEST_CHANGES"
                ? `${plan.changes.length} change ${plan.changes.length === 1 ? "request" : "requests"}`
                : `${plan.approved.length} of ${plan.total} approved`}
            </Badge>
          )}
        </span>
      }
      title={plan ? eventLabel(plan.event) : "Preparing review…"}
      description={
        plan?.self
          ? "GitHub does not allow requesting changes on your own PR, so MeatFirewall will post your notes as a comment review."
          : "Check your verdicts, change requests, and scan results before publishing to GitHub."
      }
      footer={
        <div className="mf-submit-foot">
          <Button variant="secondary" size="lg" disabled={submitting} onClick={close}>
            Cancel
          </Button>
          <span className="mf-submit-foot__spacer" />
          <span className="mf-submit-foot__note">Nothing is sent until you press publish</span>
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
        {interrupted && <ErrorBanner message={interrupted} />}
        {conflict && <ConflictNotice {...conflict} />}
        {error && (
          <ErrorBanner
            message={error}
            onRetry={!submitting ? () => void loadPlan() : undefined}
            onDismiss={() => setError(null)}
          />
        )}

        {loading && !plan && <div className="mf-submit-section__desc">Preparing review summary…</div>}

        {plan && (
          <>
            {!plan.ready && (
              <NoticeBanner variant="warn" title="Review is not complete">
                {plan.decided} of {plan.total} required files have a fresh verdict. Finish reviewing before publishing.
              </NoticeBanner>
            )}

            {plan.stale.length > 0 && (
              <NoticeBanner variant="warn" title="Files changed since your verdict">
                Review these updated files before publishing:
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
                  <Badge variant="red">Will be included</Badge>
                </div>
                {plan.changes.map((item) => (
                  <div key={item.path} className="mf-change-item">
                    <span className="mf-change-item__path">{item.path}</span>
                    <span className="mf-change-item__note">{item.note || "(No note)"}</span>
                  </div>
                ))}
              </section>
            )}

            {plan.unseen.length > 0 && (
              <section className="mf-submit-section mf-submit-section--warn" aria-label="Unseen files">
                <div className="mf-submit-section__head">
                  <span>Unseen files ({plan.unseen.length})</span>
                  <Badge variant="amber">No diff shown</Badge>
                </div>
                <p className="mf-submit-section__desc">
                  GitHub did not provide a text diff for these files (binary or too large) and they have no verdict. Approving does not mean they were read.
                </p>
                <ul className="mf-list-compact">
                  {plan.unseen.map((path) => (
                    <li key={path} className="mono">
                      {path}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <SecretsSection
              secrets={plan.secrets}
              keepSecrets={keepSecrets}
              onToggleKeep={handleToggleKeepSecret}
              disabled={submitting || loading}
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
                onValueChange={setSummary}
              />
            </div>

            <div className="mf-disclosure">
              <span>Exact review body</span>
              {outOfDate && <span className="mf-disclosure__meta" role="status">Updating…</span>}
              <span className="mf-disclosure__spacer" />
              <Button
                variant="outline"
                size="sm"
                onClick={() => setShowBodyPreview((v) => !v)}
              >
                {showBodyPreview ? "Hide preview" : "Preview"}
              </Button>
            </div>

            {showBodyPreview && (
              <pre className={cx("mf-preview-box", outOfDate && "mf-preview-box--stale")} data-testid="normal-review-preview">
                {plan.body}
              </pre>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
