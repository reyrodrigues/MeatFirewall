import { useEffect, useState } from "react"
import { toAppError, type Output, type ReviewEvent, type SubmitPlan } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Button, ErrorBanner, Modal } from "../../components"
import type { DraftStore } from "../chat"
import { NormalSubmitDialog } from "./NormalSubmitDialog"
import { SelfReviewPublishDialog, type CloudUploadInput } from "./SelfReviewPublishDialog"

export interface SubmitDialogProps {
  open: boolean
  prId: string
  cloudSignedIn?: boolean
  onCloudSignIn?: () => void | Promise<void>
  onCloudUpload?: (input: CloudUploadInput) => Promise<void>
  onClose: () => void
  onReviewPublished?: (result: { event: ReviewEvent; headSha: string }) => void
  onContextPublished?: (result: Output<"submit.context">) => void
  draftStore?: DraftStore
}

/**
 * Unified submit dialog entry point.
 * Calls `submit.plan` to determine whether this is a self-review context publish (`event === "CONTEXT"`)
 * or a normal review (`APPROVE` / `REQUEST_CHANGES` / `COMMENT`), and renders the corresponding dialog.
 */
export function SubmitDialog({
  open,
  prId,
  cloudSignedIn = false,
  onCloudSignIn,
  onCloudUpload,
  onClose,
  onReviewPublished,
  onContextPublished,
  draftStore,
}: SubmitDialogProps) {
  const core = useCore()
  const [plan, setPlan] = useState<SubmitPlan | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setPlan(null)
      setError(null)
      return
    }
    let cancelled = false
    setError(null)
    core
      .call("submit.plan", { prId })
      .then((res) => {
        if (!cancelled) setPlan(res)
      })
      .catch((err) => {
        if (!cancelled) setError(toAppError(err).message)
      })
    return () => {
      cancelled = true
    }
  }, [open, prId, core])

  if (!open) return null

  if (error) {
    return (
      <Modal
        open={open}
        onClose={onClose}
        title="Could not prepare review"
        footer={
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <ErrorBanner message={error} />
      </Modal>
    )
  }

  if (!plan) {
    return (
      <Modal open={open} onClose={onClose} title="Preparing review…">
        <div className="mf-submit-section__desc">Checking verdicts and pull request state…</div>
      </Modal>
    )
  }

  if (plan.event === "CONTEXT") {
    return (
      <SelfReviewPublishDialog
        open={open}
        prId={prId}
        expectedHeadSha={plan.headSha}
        approvedCount={plan.approved.length}
        unseenFiles={plan.unseen}
        cloudSignedIn={cloudSignedIn}
        onCloudSignIn={onCloudSignIn}
        onCloudUpload={onCloudUpload}
        onClose={onClose}
        onPublished={onContextPublished}
        draftStore={draftStore}
      />
    )
  }

  return (
    <NormalSubmitDialog
      open={open}
      prId={prId}
      onClose={onClose}
      onPublished={onReviewPublished}
      draftStore={draftStore}
    />
  )
}
