import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type ContextPreview, type Output } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Button, Checkbox, ErrorBanner, Modal, NoticeBanner, isSafeHttpsUrl } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { SecretsSection } from "./SecretsSection"
import { formatCharSize } from "./readiness"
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
  /** Optional count of approved files for the eyebrow line. */
  approvedCount?: number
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
}

interface PartialFailureState {
  commentUrl: string
  updated: boolean
  chars: number
  resolved: boolean
  minimizeError: string | null
  cloudRequested: boolean
  cloudDone: boolean
  cloudError: string | null
}

/**
 * Self-review publish dialog (design 05 + §5.5 + 5A contract).
 *
 * - Always calls `submit.contextPreview` with the same `note` and `keepSecrets` before `submit.context`,
 *   and re-previews on `conflict`.
 * - Offers Preview button for the exact comment text.
 * - Lists secret scan findings redacted by default with per-finding `keepSecrets` opt-in.
 * - Shows trimmed-content notice if anything was dropped to fit GitHub's limit.
 * - Uses a Checkbox (not a radio button) for "Also store full context in MeatFirewall Cloud",
 *   offering sign-in when signed out and noting link readability (§4.9).
 * - Recovers cleanly from partial failures (minimizing comment or cloud upload) by retrying only the failed part.
 */
export function SelfReviewPublishDialog({
  open,
  prId,
  expectedHeadSha,
  approvedCount,
  unseenFiles = [],
  cloudSignedIn = false,
  onCloudSignIn,
  onCloudUpload,
  onClose,
  onPublished,
  draftStore,
}: SelfReviewPublishDialogProps) {
  const core = useCore()
  const noteRef = useRef<TextFieldHandle>(null)
  const [preview, setPreview] = useState<ContextPreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [retryingMinimize, setRetryingMinimize] = useState(false)
  const [retryingCloud, setRetryingCloud] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)
  const [headMoved, setHeadMoved] = useState<{ changedFiles: string[]; newHeadSha?: string | null } | null>(null)
  const [keepSecrets, setKeepSecrets] = useState<string[]>([])
  const [note, setNote] = useState("")
  const [previewExpanded, setPreviewExpanded] = useState(false)
  const [storeInCloud, setStoreInCloud] = useState(false)
  const [partial, setPartial] = useState<PartialFailureState | null>(null)

  const lastPreviewSignature = useRef<string | null>(null)
  const requestSeq = useRef(0)

  const makeSignature = (n: string, keep: ReadonlyArray<string>) =>
    JSON.stringify({ note: n.trim() || undefined, keepSecrets: [...keep].sort() })

  const fetchPreview = useCallback(
    async (opts?: { note?: string; keepSecrets?: string[] }): Promise<ContextPreview | null> => {
      const seq = ++requestSeq.current
      const nextNote = opts?.note !== undefined ? opts.note : note
      const nextKeep = opts?.keepSecrets !== undefined ? opts.keepSecrets : keepSecrets
      setLoading(true)
      setError(null)
      try {
        const res = await core.call("submit.contextPreview", {
          prId,
          note: nextNote.trim() || undefined,
          keepSecrets: nextKeep,
        })
        if (seq !== requestSeq.current) return null
        lastPreviewSignature.current = makeSignature(nextNote, nextKeep)
        setPreview(res)
        return res
      } catch (err) {
        if (seq !== requestSeq.current) return null
        setError(toAppError(err).message)
        return null
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    },
    [core, prId, note, keepSecrets],
  )

  useEffect(() => {
    if (!open) return
    setError(null)
    setConflictNotice(null)
    setHeadMoved(null)
    setKeepSecrets([])
    setPreviewExpanded(false)
    setStoreInCloud(false)
    setPartial(null)
    lastPreviewSignature.current = null
    const initialNote = noteRef.current?.getValue() ?? ""
    setNote(initialNote)
    void fetchPreview({ note: initialNote, keepSecrets: [] })
  }, [open, prId])

  const handleToggleKeepSecret = (secretId: string, keep: boolean) => {
    const next = keep ? [...new Set([...keepSecrets, secretId])] : keepSecrets.filter((id) => id !== secretId)
    setKeepSecrets(next)
    setConflictNotice(null)
    void fetchPreview({ note: noteRef.current?.getValue() ?? note, keepSecrets: next })
  }

  const handleTogglePreview = async () => {
    const currentNote = noteRef.current?.getValue() ?? note
    const sig = makeSignature(currentNote, keepSecrets)
    if (!previewExpanded) {
      setPreviewExpanded(true)
      if (sig !== lastPreviewSignature.current) {
        await fetchPreview({ note: currentNote, keepSecrets })
      }
    } else if (sig !== lastPreviewSignature.current) {
      await fetchPreview({ note: currentNote, keepSecrets })
    } else {
      setPreviewExpanded(false)
    }
  }

  const handleSignIn = async () => {
    if (!onCloudSignIn) return
    setSigningIn(true)
    setError(null)
    try {
      await onCloudSignIn()
    } catch (err) {
      setError(toAppError(err).message)
    } finally {
      setSigningIn(false)
    }
  }

  const handlePublish = async () => {
    setPublishing(true)
    setError(null)
    setConflictNotice(null)
    setHeadMoved(null)

    const currentNote = noteRef.current?.getValue() ?? note
    const trimmedNote = currentNote.trim() || undefined

    try {
      // 5A contract: always call submit.contextPreview with the exact same note/keepSecrets before submit.context.
      const prevSecretIds = new Set(preview?.secrets.map((s) => s.id) ?? [])
      const freshPreview = await fetchPreview({ note: currentNote, keepSecrets })
      if (!freshPreview) return

      const unseenSecrets = freshPreview.secrets.filter((s) => !prevSecretIds.has(s.id) && !keepSecrets.includes(s.id))
      if (unseenSecrets.length > 0 && preview !== null) {
        setPreviewExpanded(true)
        setConflictNotice("New possible secrets were found in the updated comment. Review them before publishing.")
        return
      }

      const result = await core.call("submit.context", {
        prId,
        note: trimmedNote,
        keepSecrets,
        expectedHeadSha,
      })

      const wantsCloud = storeInCloud && cloudSignedIn && Boolean(onCloudUpload)
      let cloudError: string | null = null
      let cloudDone = !wantsCloud

      if (wantsCloud && onCloudUpload) {
        try {
          await onCloudUpload({
            prId,
            commentUrl: result.url,
            note: trimmedNote,
            keepSecrets,
          })
          cloudDone = true
        } catch (err) {
          cloudError = toAppError(err).message
        }
      }

      if (!result.resolved || cloudError) {
        setPartial({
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

      noteRef.current?.clear()
      onPublished?.(result)
      onClose()
    } catch (err) {
      const appErr = toAppError(err)
      if (appErr.code === "conflict") {
        // 5A contract: re-preview on conflict so the user sees the exact updated comment before publishing.
        await fetchPreview({ note: currentNote, keepSecrets })
        setPreviewExpanded(true)
        setConflictNotice(appErr.message || "The context comment changed since it was previewed. Review the updated preview and publish again.")
      } else if (appErr.code === "head_moved") {
        let changedFiles: string[] = []
        let newHeadSha: string | null =
          typeof appErr.details?.headSha === "string" ? appErr.details.headSha : null
        try {
          const refreshedView = await core.call("prs.refresh", { prId })
          newHeadSha = refreshedView.details?.headSha ?? newHeadSha
          changedFiles = refreshedView.files.filter((f) => f.verdictStale).map((f) => f.path)
        } catch {
          // Keep going to display head-moved notice.
        }
        setHeadMoved({ changedFiles, newHeadSha })
      } else {
        setError(appErr.message)
      }
    } finally {
      setPublishing(false)
    }
  }

  /** Retries ONLY minimizing the already-posted comment (core 5A skips re-posting when body matches). */
  const handleRetryMinimize = async () => {
    if (!partial) return
    setRetryingMinimize(true)
    setError(null)
    const currentNote = noteRef.current?.getValue() ?? note
    const trimmedNote = currentNote.trim() || undefined
    try {
      await fetchPreview({ note: currentNote, keepSecrets })
      const res = await core.call("submit.context", {
        prId,
        note: trimmedNote,
        keepSecrets,
        expectedHeadSha,
      })
      const next: PartialFailureState = {
        ...partial,
        commentUrl: res.url,
        resolved: res.resolved,
        minimizeError: res.resolved ? null : "Minimizing the comment still failed. You can try again or resolve it on GitHub.",
      }
      setPartial(next)
      if (next.resolved && next.cloudDone) {
        noteRef.current?.clear()
        onPublished?.(res)
        onClose()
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
    const currentNote = noteRef.current?.getValue() ?? note
    const trimmedNote = currentNote.trim() || undefined
    try {
      await onCloudUpload({
        prId,
        commentUrl: partial.commentUrl,
        note: trimmedNote,
        keepSecrets,
      })
      const next: PartialFailureState = {
        ...partial,
        cloudDone: true,
        cloudError: null,
      }
      setPartial(next)
      if (next.resolved && next.cloudDone) {
        noteRef.current?.clear()
        onPublished?.({
          url: next.commentUrl,
          resolved: next.resolved,
          updated: next.updated,
          chars: next.chars,
        })
        onClose()
      }
    } catch (err) {
      setPartial((prev) => (prev ? { ...prev, cloudError: toAppError(err).message } : prev))
    } finally {
      setRetryingCloud(false)
    }
  }

  const busy = publishing || retryingMinimize || retryingCloud
  const countApproved = approvedCount ?? preview?.counts.verdicts ?? 0

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="wide"
      closeOnBackdrop={!busy}
      closeOnEscape={!busy}
      eyebrow={
        <span className="mf-submit-eyebrow">
          <span className="mf-submit-logo" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor">
              <path d="M12 2c1 4-1 5-3 7S5 13 5 16a7 7 0 0 0 14 0c0-3-2-5-4-7-1 1-2 1-2 1 1-2 1-5-1-8Z" />
            </svg>
          </span>
          <span>
            Submit review · {countApproved} {countApproved === 1 ? "file" : "files"} approved
          </span>
        </span>
      }
      title={partial ? "Published with incomplete steps" : "Approve your own PR?"}
      description={
        partial
          ? "Your review context comment is live on GitHub, but one or more follow-up steps failed. Retry only the failed step below."
          : "GitHub doesn't let you approve a PR you authored. MeatFirewall will publish your review context as one long comment and immediately resolve it, so a third-party reviewer using MeatFirewall can import it."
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
            <Button variant="secondary" size="lg" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <span className="mf-submit-foot__spacer" />
            <span className="mf-submit-foot__note">Nothing is sent until you press publish</span>
            <Button
              variant="primary"
              size="lg"
              disabled={busy || loading || !preview || Boolean(headMoved)}
              onClick={() => void handlePublish()}
            >
              {publishing
                ? "Publishing…"
                : preview?.updatesExisting
                  ? "Update context & resolve"
                  : "Post context & resolve"}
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
            {headMoved && <HeadMovedNotice changedFiles={headMoved.changedFiles} newHeadSha={headMoved.newHeadSha} />}
            {conflictNotice && (
              <NoticeBanner variant="warn" title="Preview updated">
                {conflictNotice}
              </NoticeBanner>
            )}
            {error && (
              <ErrorBanner
                message={error}
                onRetry={!busy ? () => void fetchPreview() : undefined}
                onDismiss={() => setError(null)}
              />
            )}

            {loading && !preview && <div className="mf-submit-section__desc">Building context preview…</div>}

            {preview && (
              <>
                <div className="mf-kv-list">
                  <div className="mf-kv">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                      <path d="m5 13 4 4L19 7" />
                    </svg>
                    <b>Authoring sessions</b>
                    <span>
                      — {preview.counts.sessions} {preview.counts.sessions === 1 ? "session" : "sessions"},{" "}
                      {preview.counts.prompts} {preview.counts.prompts === 1 ? "prompt" : "prompts"}
                    </span>
                    <span className="mf-kv__spacer" />
                    <span className="mf-kv__val">included</span>
                  </div>
                  <div className="mf-kv">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                      <path d="m5 13 4 4L19 7" />
                    </svg>
                    <b>Per-file briefs</b>
                    <span>
                      — {preview.counts.briefs} {preview.counts.briefs === 1 ? "brief" : "briefs"} with diff hashes, score &amp; rationale
                    </span>
                    <span className="mf-kv__spacer" />
                    <span className="mf-kv__val">reusable if diff unchanged</span>
                  </div>
                  <div className="mf-kv">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                      <path d="m5 13 4 4L19 7" />
                    </svg>
                    <b>Recent edit rationales</b>
                    <span>— {preview.counts.edits} edits with intent and snippets</span>
                    <span className="mf-kv__spacer" />
                    <span className="mf-kv__val">per file</span>
                  </div>
                  <div className="mf-kv">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                      <path d="m5 13 4 4L19 7" />
                    </svg>
                    <b>Verdicts &amp; Q&amp;A</b>
                    <span>
                      — {preview.counts.verdicts} {preview.counts.verdicts === 1 ? "verdict" : "verdicts"},{" "}
                      {preview.counts.qa} chat {preview.counts.qa === 1 ? "exchange" : "exchanges"}
                    </span>
                    <span className="mf-kv__spacer" />
                    <span className="mf-kv__val">included</span>
                  </div>
                </div>

                <div className="mf-disclosure">
                  <span>
                    Machine-readable payload <code>meatfirewall-context</code>
                  </span>
                  <span className="mf-disclosure__spacer" />
                  <span className="mf-disclosure__meta">
                    {formatCharSize(preview.chars)} · under {Math.round(preview.limit / 1000)}k limit
                  </span>
                  <Button variant="outline" size="sm" disabled={loading} onClick={() => void handleTogglePreview()}>
                    {previewExpanded ? "Hide preview" : "Preview"}
                  </Button>
                </div>

                {previewExpanded && (
                  <pre className="mf-preview-box" data-testid="context-preview-body">
                    {preview.body}
                  </pre>
                )}

                {preview.dropped.length > 0 && (
                  <NoticeBanner variant="warn" title="Some content was trimmed to fit GitHub's comment limit">
                    <ul className="mf-list-compact" style={{ marginTop: 4 }}>
                      {preview.dropped.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </NoticeBanner>
                )}

                {unseenFiles.length > 0 && (
                  <NoticeBanner variant="warn" title={`Unseen files (${unseenFiles.length})`}>
                    No text diff was available for these files (binary or too large), so they were not reviewed:
                    <ul className="mf-list-compact" style={{ marginTop: 4 }}>
                      {unseenFiles.map((path) => (
                        <li key={path} className="mono">
                          {path}
                        </li>
                      ))}
                    </ul>
                  </NoticeBanner>
                )}

                <SecretsSection
                  secrets={preview.secrets}
                  keepSecrets={keepSecrets}
                  onToggleKeep={handleToggleKeepSecret}
                  disabled={busy || loading}
                />

                <div className="mf-dest-card">
                  <span className="mf-dest-card__icon" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="m5 13 4 4L19 7" />
                    </svg>
                  </span>
                  <div>
                    <div className="mf-dest-card__title">
                      {preview.updatesExisting
                        ? "Update existing resolved comment on this PR"
                        : "Post to this PR as a resolved comment"}
                    </div>
                    <div className="mf-dest-card__desc">
                      Updates the existing MeatFirewall context comment if there is one, then minimizes it as &ldquo;resolved&rdquo;.
                    </div>
                  </div>
                </div>

                <div className="mf-cloud-option">
                  <Checkbox
                    card
                    checked={storeInCloud}
                    disabled={busy}
                    label="Also store full context in MeatFirewall Cloud"
                    description="Keeps the untrimmed snapshot and adds a short token link to the comment. Anyone holding the link can read that context, which matches who can already read the PR comment."
                    onChange={setStoreInCloud}
                  />
                  {!cloudSignedIn && (
                    <div className="mf-cloud-signin" data-testid="cloud-signin-prompt">
                      <span>
                        {storeInCloud
                          ? "Sign in to MeatFirewall Cloud to store the untrimmed snapshot."
                          : "Requires a MeatFirewall account to store full context in the cloud."}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={signingIn || !onCloudSignIn}
                        onClick={() => void handleSignIn()}
                      >
                        {signingIn ? "Signing in…" : "Sign in"}
                      </Button>
                    </div>
                  )}
                </div>

                <div className="mf-note-box">
                  <div className="mf-note-box__label">Summary (optional)</div>
                  <TextField
                    ref={noteRef}
                    draftKey={`context-note:${prId}`}
                    store={draftStore}
                    className="mf-note-box__field"
                    placeholder="Add an optional note to include at the top of your review context comment…"
                    aria-label="Context publish summary"
                    disabled={busy}
                    rows={2}
                    maxHeight={120}
                    onValueChange={setNote}
                  />
                </div>

                <div className="mf-privacy-foot">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <rect x="4" y="10" width="16" height="10" rx="2" />
                    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
                  </svg>
                  <span>
                    This comment will contain prompts, code snippets, briefs and Q&amp;A from your authoring sessions. Anyone who can see this PR can read it. GitHub blocks approvals on your own PR; change requests are posted as a comment review instead.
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
