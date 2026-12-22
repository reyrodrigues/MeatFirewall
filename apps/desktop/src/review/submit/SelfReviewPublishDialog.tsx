import { useEffect, useRef, useState } from "react"
import { toAppError, type ContextPreview, type Output } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Button, Checkbox, ErrorBanner, Modal, NoticeBanner, isSafeHttpsUrl } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { ConflictNotice } from "./ConflictNotice"
import { submitDrafts } from "./drafts"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { describePreviewChanges, isInterrupted, publishOnce, useHeadGuard, type ShownFile } from "./publish"
import { SecretsSection } from "./SecretsSection"
import { formatCharSize } from "./readiness"
import { PreviewDisclosure, UnseenFilesNotice, useSubmitPreview } from "./useSubmitPreview"
import "./submit.css"

export interface CloudUploadInput {
  prId: string
  commentUrl: string
  note?: string
  keepSecrets: string[]
}

export interface SelfReviewPublishDialogProps {
  open: boolean
  prId: string
  /** Head SHA expected when publishing (usually from `submit.plan` or `prView.details.headSha`). */
  expectedHeadSha: string
  /** Files the author flagged, with their notes. They go with the context. */
  flags?: ReadonlyArray<{ path: string; note: string }>
  /** Optional list of unseen files (no diff shown) from `submit.plan`. */
  unseenFiles?: ReadonlyArray<string>
  /** Whether the user is signed in to MeatFirewall Cloud (defaults to false). */
  cloudSignedIn?: boolean
  /** Called when the user clicks "Sign in" in the MeatFirewall Cloud option. */
  onCloudSignIn?: () => void | Promise<void>
  /**
   * Optional cloud upload handler (wired by WP 6B / integrator).
   * If this rejects after `submit.context` succeeds, the dialog enters partial-failure recovery
   * and offers to retry ONLY the cloud upload.
   */
  onCloudUpload?: (input: CloudUploadInput) => Promise<void>
  onClose: () => void
  onPublished?: (result: Output<"submit.context">) => void
  draftStore?: DraftStore
  /** The commit the review window shows. Publishing is refused for any other. */
  shownHeadSha?: string
  /** The files the window shows at that commit, to list what changed if the head moved. */
  shownFiles?: ReadonlyArray<ShownFile>
}

interface PartialFailureState {
  note?: string
  keep: string[]
  commentUrl: string
  updated: boolean
  chars: number
  resolved: boolean
  minimizeError: string | null
  cloudRequested: boolean
  cloudDone: boolean
  cloudError: string | null
}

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
  cloudSignedIn = false,
  onCloudSignIn,
  onCloudUpload,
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
  const [retryingCloud, setRetryingCloud] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [storeInCloud, setStoreInCloud] = useState(false)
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
      setStoreInCloud(false)
      setPartial(null)
    },
  })

  const preview = state.shown?.data ?? null

  useEffect(() => {
    if (open && expectedHeadSha !== expected(expectedHeadSha)) void report(expectedHeadSha)
  }, [open, expectedHeadSha, expected, report])

  const cloudAvailable = cloudSignedIn && Boolean(onCloudUpload)

  const handleSignIn = async () => {
    if (!onCloudSignIn) return
    setSigningIn(true)
    state.setError(null)
    try {
      await onCloudSignIn()
    } catch (err) {
      state.setError(toAppError(err).message)
    } finally {
      setSigningIn(false)
    }
  }

  const finish = (result: Output<"submit.context">) => {
    noteRef.current?.clear()
    draftStore.remove(draftKey)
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

      const wantsCloud = storeInCloud && cloudAvailable
      let cloudError: string | null = null
      let cloudDone = !wantsCloud

      if (wantsCloud && onCloudUpload) {
        try {
          await onCloudUpload({ prId, commentUrl: result.url, note: sent.note, keepSecrets: sent.keep })
          cloudDone = true
        } catch (err) {
          cloudError = toAppError(err).message
        }
      }

      if (!result.resolved || cloudError) {
        setPartial({
          ...sent,
          commentUrl: result.url,
          updated: result.updated,
          chars: result.chars,
          resolved: result.resolved,
          minimizeError: result.resolved ? null : "GitHub posted the comment, but minimizing (resolving) it failed.",
          cloudRequested: wantsCloud,
          cloudDone,
          cloudError,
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
      if (next.resolved && next.cloudDone) {
        finish({ url: next.commentUrl, resolved: true, updated: next.updated, chars: next.chars })
      }
    } catch (err) {
      setPartial((prev) => (prev ? { ...prev, minimizeError: toAppError(err).message } : prev))
    } finally {
      setRetryingMinimize(false)
    }
  }

  /** Retries ONLY the cloud upload without touching GitHub again. */
  const handleRetryCloud = async () => {
    if (!partial || !onCloudUpload) return
    setRetryingCloud(true)
    try {
      await onCloudUpload({
        prId,
        commentUrl: partial.commentUrl,
        note: partial.note,
        keepSecrets: partial.keep,
      })
      const next: PartialFailureState = {
        ...partial,
        cloudDone: true,
        cloudError: null,
      }
      setPartial(next)
      if (next.resolved && next.cloudDone) {
        finish({ url: next.commentUrl, resolved: next.resolved, updated: next.updated, chars: next.chars })
      }
    } catch (err) {
      setPartial((prev) => (prev ? { ...prev, cloudError: toAppError(err).message } : prev))
    } finally {
      setRetryingCloud(false)
    }
  }

  const busy = publishing || retryingMinimize || retryingCloud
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
          ? "Your comment is on GitHub, but a later step failed. Retry that step below; nothing is posted twice."
          : `${preview?.updatesExisting ? "This updates your earlier comment on the pull request" : "This posts one comment on the pull request, already resolved"}. Colleagues who open it in MeatFirewall start from what you know. It approves nothing.`
      }
      footer={
        partial ? (
          <div className="mf-submit-foot">
            <span className="mf-submit-foot__note">The GitHub comment is already published.</span>
            <span className="mf-submit-foot__spacer" />
            <Button
              variant="primary"
              size="lg"
              disabled={busy}
              onClick={() => {
                onPublished?.({
                  url: partial.commentUrl,
                  resolved: partial.resolved,
                  updated: partial.updated,
                  chars: partial.chars,
                })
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
            <span className="mf-submit-foot__note">Nothing is sent until you press upload</span>
            <Button
              variant="primary"
              size="lg"
              data-voice="publish"
              disabled={busy || state.loading || state.outOfDate || Boolean(headMoved)}
              onClick={() => void handlePublish()}
            >
              {publishing
                ? "Uploading…"
                : preview?.updatesExisting
                  ? "Update context"
                  : "Upload context"}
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
                  <a className="mf-link mono" href={partial.commentUrl} target="_blank" rel="noreferrer">
                    {partial.commentUrl}
                  </a>
                  .
                </>
              ) : (
                "Your comment was posted to GitHub."
              )}
            </NoticeBanner>

            {!partial.resolved && (
              <ErrorBanner
                title="Resolving comment failed"
                message={partial.minimizeError ?? "Could not minimize the context comment on GitHub."}
                retryLabel={retryingMinimize ? "Retrying…" : "Retry resolving comment"}
                onRetry={!busy ? () => void handleRetryMinimize() : undefined}
              />
            )}

            {partial.cloudRequested && !partial.cloudDone && (
              <ErrorBanner
                title="MeatFirewall Cloud upload failed"
                message={partial.cloudError ?? "Could not store full context in MeatFirewall Cloud."}
                retryLabel={retryingCloud ? "Retrying…" : "Retry cloud upload"}
                onRetry={!busy ? () => void handleRetryCloud() : undefined}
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
                <dl className="mf-contents" aria-label="What goes with it">
                  <div><dt>Agent sessions</dt><dd>{count(preview.counts.sessions, "session")} with {count(preview.counts.prompts, "prompt")}</dd></div>
                  <div><dt>Briefs</dt><dd>{count(preview.counts.briefs, "file")}</dd></div>
                  <div><dt>Edits</dt><dd>{count(preview.counts.edits, "edit")}, each with its reason</dd></div>
                  <div><dt>Your decisions</dt><dd>{count(preview.counts.verdicts, "file")}</dd></div>
                  <div><dt>Your questions</dt><dd>{preview.counts.qa === 0 ? "None" : `${preview.counts.qa}, with the answers`}</dd></div>
                </dl>

                <PreviewDisclosure
                  label={`The exact comment, ${formatCharSize(preview.chars)}`}
                  outOfDate={state.outOfDate}
                  expanded={state.previewExpanded}
                  onToggle={() => state.setPreviewExpanded((v) => !v)}
                  body={preview.body}
                  testId="context-preview-body"
                />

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

                {(onCloudSignIn || onCloudUpload) && (
                  <div className="mf-cloud-option">
                    <Checkbox
                      card
                      checked={storeInCloud && cloudAvailable}
                      disabled={busy || !cloudAvailable}
                      label="Also store full context in MeatFirewall Cloud"
                      description="Keeps the untrimmed snapshot and adds a short token link to the comment. Anyone holding the link can read that context, which matches who can already read the PR comment."
                      onChange={setStoreInCloud}
                    />
                    {!cloudAvailable && (
                      <div className="mf-cloud-signin" data-testid="cloud-signin-prompt">
                        <span>
                          {!cloudSignedIn
                            ? "Sign in to MeatFirewall Cloud to use this."
                            : "Cloud storage isn't available in this version yet."}
                        </span>
                        {!cloudSignedIn && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={signingIn || !onCloudSignIn}
                            onClick={() => void handleSignIn()}
                          >
                            {signingIn ? "Signing in…" : "Sign in"}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}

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

                <div className="mf-privacy-foot">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <rect x="4" y="10" width="16" height="10" rx="2" />
                    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
                  </svg>
                  <span>
                    It contains prompts and code from your agent sessions. Anyone who can see this PR can read it.
                  </span>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
