import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type Output, type ReviewEvent, type SubmitPlan } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Badge, Button, ErrorBanner, Modal, NoticeBanner } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { SecretsSection } from "./SecretsSection"
import "./submit.css"

export interface NormalSubmitDialogProps {
  open: boolean
  prId: string
  onClose: () => void
  onPublished?: (result: { event: ReviewEvent; headSha: string }) => void
  draftStore?: DraftStore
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

/**
 * Normal review submit dialog (§5.4, §7.2, CONTRACT fd3ae9d).
 * Lists change-request notes, unseen files, and secret scan findings (redacted by default)
 * before anything is sent to GitHub. Handles head-commit-moved conflicts by refreshing.
 */
export function NormalSubmitDialog({ open, prId, onClose, onPublished, draftStore }: NormalSubmitDialogProps) {
  const core = useCore()
  const summaryRef = useRef<TextFieldHandle>(null)
  const [plan, setPlan] = useState<SubmitPlan | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [keepSecrets, setKeepSecrets] = useState<string[]>([])
  const [summary, setSummary] = useState("")
  const [showBodyPreview, setShowBodyPreview] = useState(false)
  const [headMoved, setHeadMoved] = useState<{ changedFiles: string[]; newHeadSha?: string | null } | null>(null)
  const lastPlannedSummary = useRef<string>("")
  const requestSeq = useRef(0)

  const loadPlan = useCallback(
    async (opts?: { summary?: string; keepSecrets?: string[] }) => {
      const seq = ++requestSeq.current
      setLoading(true)
      setError(null)
      const nextSummary = opts?.summary !== undefined ? opts.summary : summary
      const nextKeep = opts?.keepSecrets !== undefined ? opts.keepSecrets : keepSecrets
      try {
        const result = await core.call("submit.plan", {
          prId,
          summary: nextSummary.trim() ? nextSummary : undefined,
          keepSecrets: nextKeep,
        })
        if (seq !== requestSeq.current) return null
        lastPlannedSummary.current = nextSummary
        setPlan(result)
        return result
      } catch (err) {
        if (seq !== requestSeq.current) return null
        setError(toAppError(err).message)
        return null
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    },
    [core, prId, summary, keepSecrets],
  )

  useEffect(() => {
    if (!open) return
    setHeadMoved(null)
    setError(null)
    setKeepSecrets([])
    setShowBodyPreview(false)
    void loadPlan({ summary: summaryRef.current?.getValue() ?? "", keepSecrets: [] })
  }, [open, prId])

  const handleToggleKeepSecret = (secretId: string, keep: boolean) => {
    const next = keep ? [...new Set([...keepSecrets, secretId])] : keepSecrets.filter((id) => id !== secretId)
    setKeepSecrets(next)
    void loadPlan({ keepSecrets: next })
  }

  const handlePublish = async () => {
    if (!plan) return
    setSubmitting(true)
    setError(null)
    setHeadMoved(null)

    try {
      let activePlan = plan
      const currentSummary = summaryRef.current?.getValue() ?? summary
      // Re-plan if the user edited the summary since the last plan so secrets & body are fresh.
      if (currentSummary !== lastPlannedSummary.current) {
        const refreshed = await loadPlan({ summary: currentSummary, keepSecrets })
        if (!refreshed) return
        const prevIds = new Set(plan.secrets.map((s) => s.id))
        const newlyFound = refreshed.secrets.filter((s) => !prevIds.has(s.id) && !keepSecrets.includes(s.id))
        if (newlyFound.length > 0) {
          setError("New possible secrets were found in your summary. Review them below before publishing.")
          return
        }
        activePlan = refreshed
      }

      if (!activePlan.ready || activePlan.stale.length > 0) {
        setError("Every non-low-touch file needs a fresh verdict before publishing.")
        return
      }

      const event: ReviewEvent = activePlan.event === "CONTEXT" ? "COMMENT" : activePlan.event
      await core.call("submit.review", {
        prId,
        event,
        body: activePlan.body,
        keepSecrets,
        expectedHeadSha: activePlan.headSha,
      })
      summaryRef.current?.clear()
      onPublished?.({ event, headSha: activePlan.headSha })
      onClose()
    } catch (err) {
      const appErr = toAppError(err)
      if (appErr.code === "head_moved") {
        let changedFiles: string[] = []
        let newHeadSha: string | null =
          typeof appErr.details?.headSha === "string" ? appErr.details.headSha : null
        try {
          const refreshedView: Output<"prs.refresh"> = await core.call("prs.refresh", { prId })
          newHeadSha = refreshedView.details?.headSha ?? newHeadSha
          changedFiles = refreshedView.files.filter((f) => f.verdictStale).map((f) => f.path)
        } catch {
          // Even if refresh fails, still reload plan and show the head-moved notice.
        }
        const refreshedPlan = await loadPlan({ keepSecrets })
        if (changedFiles.length === 0 && refreshedPlan?.stale.length) {
          changedFiles = refreshedPlan.stale
        }
        setHeadMoved({ changedFiles, newHeadSha })
      } else {
        setError(appErr.message)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const canPublish = Boolean(
    plan &&
      plan.ready &&
      plan.stale.length === 0 &&
      !loading &&
      !submitting &&
      !headMoved,
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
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
      title={plan ? eventLabel(plan.event) : "Review summary"}
      description={
        plan?.self
          ? "GitHub does not allow requesting changes on your own PR, so MeatFirewall will post your notes as a comment review."
          : "Check your verdicts, change requests, and scan results before publishing to GitHub."
      }
      footer={
        <div className="mf-submit-foot">
          <Button variant="secondary" size="lg" disabled={submitting} onClick={onClose}>
            Cancel
          </Button>
          <span className="mf-submit-foot__spacer" />
          <span className="mf-submit-foot__note">Nothing is sent until you press publish</span>
          <Button
            variant={plan?.event === "REQUEST_CHANGES" ? "danger" : "primary"}
            size="lg"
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
        {headMoved && <HeadMovedNotice changedFiles={headMoved.changedFiles} newHeadSha={headMoved.newHeadSha} />}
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
                draftKey={`submit-summary:${prId}`}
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
              <span className="mf-disclosure__spacer" />
              <Button
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => {
                  const nextOpen = !showBodyPreview
                  setShowBodyPreview(nextOpen)
                  if (nextOpen && summary !== lastPlannedSummary.current) {
                    void loadPlan({ summary, keepSecrets })
                  }
                }}
              >
                {showBodyPreview ? "Hide preview" : "Preview"}
              </Button>
            </div>

            {showBodyPreview && (
              <pre className="mf-preview-box" data-testid="normal-review-preview">
                {plan.body}
              </pre>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
