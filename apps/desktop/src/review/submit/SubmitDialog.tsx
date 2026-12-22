import { useEffect, useRef, useState } from "react"
import { toAppError, type Output, type ReviewEvent, type SubmitPlan } from "@meatfirewall/shared"
import { onCoreRestarted, useCore } from "../../bridge"
import { Button, ErrorBanner, Modal } from "../../components"
import type { DraftStore } from "../chat"
import { NormalSubmitDialog } from "./NormalSubmitDialog"
import type { ShownFile } from "./publish"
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
  /** The commit the review window shows. Publishing is refused for any other. */
  shownHeadSha?: string
  /** The files the window shows at that commit, to list what changed if the head moved. */
  shownFiles?: ReadonlyArray<ShownFile>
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
  shownHeadSha,
  shownFiles,
}: SubmitDialogProps) {
  const core = useCore()
  const [plan, setPlan] = useState<SubmitPlan | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** Which of the two dialogs was opened. It never swaps under the person. */
  const route = useRef<"self" | "normal" | null>(null)

  useEffect(() => {
    if (!open) return
    let seq = 0
    const load = () => {
      const request = ++seq
      core
        .call("submit.plan", { prId })
        .then((res) => {
          if (request !== seq) return
          route.current ??= res.event === "CONTEXT" ? "self" : "normal"
          setPlan(res)
          setError(null)
        })
        .catch((err) => {
          if (request === seq && !route.current) setError(toAppError(err).message)
        })
    }
    load()
    // The normal dialog asks for its own plan again; here only what this component hands down.
    const stop = onCoreRestarted(core, () => {
      if (route.current !== "normal") load()
    })
    return () => {
      seq++
      stop()
      route.current = null
      setPlan(null)
      setError(null)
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

  if (route.current === "self") {
    return (
      <SelfReviewPublishDialog
        key={prId}
        shownHeadSha={shownHeadSha}
        shownFiles={shownFiles}
        open={open}
        prId={prId}
        expectedHeadSha={plan.headSha}
        checkedCount={plan.decided}
        flags={plan.changes}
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
      key={prId}
      shownHeadSha={shownHeadSha}
      shownFiles={shownFiles}
      open={open}
      prId={prId}
      onClose={onClose}
      onPublished={onReviewPublished}
      draftStore={draftStore}
    />
  )
}
