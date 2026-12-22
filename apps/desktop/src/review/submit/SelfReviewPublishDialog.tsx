import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type ContextPreview, type Output } from "@meatfirewall/shared"
import { onCoreRestarted, useCore } from "../../bridge"
import { Button, Checkbox, ErrorBanner, Modal, NoticeBanner, cx, isSafeHttpsUrl } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { ConflictNotice, type Conflict } from "./ConflictNotice"
import { submitDrafts } from "./drafts"
import { HeadMovedNotice } from "./HeadMovedNotice"
import { describePreviewChanges, isInterrupted, publishOnce, useHeadGuard, type ShownFile } from "./publish"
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
  /** Files the author has been through, for the eyebrow line. */
  checkedCount?: number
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

/** How long typing must pause before the preview is made again. */
const REPREVIEW_MS = 350

/** A preview together with what it was made from: `previewHash` stands for exactly these. */
interface Shown {
  preview: ContextPreview
  note: string
  keep: string[]
}

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((id) => b.includes(id))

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

/**
 * The author's upload: their first pass and the context behind the PR, for the colleagues who
 * review it next. It approves nothing.
 *
 * - Sends the hash of the preview on screen. On `conflict` it shows the new one, says what changed,
 *   and waits for another click.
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
  checkedCount,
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
  const [shown, setShown] = useState<Shown | null>(null)
  const [loading, setLoading] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [retryingMinimize, setRetryingMinimize] = useState(false)
  const [retryingCloud, setRetryingCloud] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [interrupted, setInterrupted] = useState<string | null>(null)
  const [keepSecrets, setKeepSecrets] = useState<string[]>([])
  const [note, setNote] = useState("")
  const [previewExpanded, setPreviewExpanded] = useState(false)
  const [storeInCloud, setStoreInCloud] = useState(false)
  const [partial, setPartial] = useState<PartialFailureState | null>(null)

  const shownRef = useRef<Shown | null>(null)
  shownRef.current = shown
  const wanted = useRef({ note, keep: keepSecrets })
  wanted.current = { note, keep: keepSecrets }
  const requestSeq = useRef(0)
  const busyRef = useRef(false)
  const { headMoved, expected, report } = useHeadGuard(core, prId, open, shownHeadSha, shownFiles)
  const preview = shown?.preview ?? null

  const fetchPreview = useCallback(
    async (next: { note: string; keep: string[] } = wanted.current): Promise<ContextPreview | null> => {
      const seq = ++requestSeq.current
      setLoading(true)
      setError(null)
      try {
        const res = await core.call("submit.contextPreview", {
          prId,
          note: next.note.trim() || undefined,
          keepSecrets: next.keep,
        })
        if (seq !== requestSeq.current) return null
        setShown({ preview: res, note: next.note, keep: next.keep })
        return res
      } catch (err) {
        if (seq === requestSeq.current) setError(toAppError(err).message)
        return null
      } finally {
        if (seq === requestSeq.current) setLoading(false)
      }
    },
    [core, prId],
  )

  /** Fetches again and, when the comment differs from the one on screen, says how. */
  const reload = useCallback(
    async (message: string, always: boolean) => {
      const before = shownRef.current?.preview
      const after = await fetchPreview()
      const diff = before && after ? describePreviewChanges(before, after) : { changes: [], added: "" }
      if (always || diff.changes.length) setConflict({ message, ...diff })
      if (diff.changes.length) setPreviewExpanded(true)
    },
    [fetchPreview],
  )

  useEffect(() => {
    if (!open) return
    const draft = draftStore.get(draftKey) ?? ""
    setShown(null)
    setError(null)
    setConflict(null)
    setInterrupted(null)
    setKeepSecrets([])
    setNote(draft)
    setPreviewExpanded(false)
    setStoreInCloud(false)
    setPartial(null)
    void fetchPreview({ note: draft, keep: [] })
  }, [open, prId])

  // Refresh the preview shortly after typing stops.
  useEffect(() => {
    if (!open || !shown || partial || note.trim() === shown.note.trim()) return
    const timer = setTimeout(() => void fetchPreview(), REPREVIEW_MS)
    return () => clearTimeout(timer)
  }, [open, note, shown, partial, fetchPreview])

  useEffect(() => {
    if (!open || partial) return
    return onCoreRestarted(core, () => void reload("MeatFirewall's core restarted, and this comment is different now.", false))
  }, [core, open, partial, reload])

  useEffect(() => {
    if (open && expectedHeadSha !== expected(expectedHeadSha)) void report(expectedHeadSha)
  }, [open, expectedHeadSha, expected, report])

  const outOfDate = !shown || note.trim() !== shown.note.trim() || !sameIds(keepSecrets, shown.keep)
  const cloudAvailable = cloudSignedIn && Boolean(onCloudUpload)

  const handleToggleKeepSecret = (secretId: string, keep: boolean) => {
    const next = keep ? [...new Set([...keepSecrets, secretId])] : keepSecrets.filter((id) => id !== secretId)
    setKeepSecrets(next)
    void fetchPreview({ note: wanted.current.note, keep: next })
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

  const finish = (result: Output<"submit.context">) => {
    noteRef.current?.clear()
    draftStore.remove(draftKey)
    onPublished?.(result)
    onClose()
  }

  const handlePublish = async () => {
    if (!shown || busyRef.current) return
    const typed = noteRef.current?.getValue() ?? note
    if (typed.trim() !== shown.note.trim()) return setNote(typed)
    const headSha = expected(expectedHeadSha)

    busyRef.current = true
    setPublishing(true)
    setError(null)
    setConflict(null)
    setInterrupted(null)
    const sent = { note: shown.note.trim() || undefined, keep: shown.keep }

    try {
      const result = await publishOnce(core, () =>
        core.call("submit.context", {
          prId,
          note: sent.note,
          keepSecrets: sent.keep,
          expectedHeadSha: headSha,
          previewHash: shown.preview.previewHash,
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
      if (isInterrupted(appErr)) setInterrupted(appErr.message)
      else if (appErr.code === "conflict") await reload(appErr.message, true)
      else if (appErr.code === "head_moved") {
        await report(typeof appErr.details?.headSha === "string" ? appErr.details.headSha : null)
      } else setError(appErr.message)
    } finally {
      busyRef.current = false
      setPublishing(false)
    }
  }

  /** Retries ONLY minimizing the already-posted comment: nothing is posted or edited. */
  const handleRetryMinimize = async () => {
    if (!partial) return
    setRetryingMinimize(true)
    setError(null)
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
  const checked = checkedCount ?? preview?.counts.verdicts ?? 0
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
      eyebrow={
        <span className="mf-submit-eyebrow">
          <span>
First pass · {checked} {checked === 1 ? "file" : "files"} checked{flags.length ? `, ${flags.length} flagged` : ""}
          </span>
        </span>
      }
      title={partial ? "Uploaded with incomplete steps" : "Upload context for your colleagues"}
      description={
        partial
          ? "Your review context comment is live on GitHub, but one or more follow-up steps failed. Retry only the failed step below."
          : "This posts one comment to the pull request, already resolved so it stays out of the way. Colleagues who open the PR in MeatFirewall start from your agent sessions, briefs, questions and flags. It does not approve anything."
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
              disabled={busy || loading || outOfDate || Boolean(headMoved)}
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
            {interrupted && <ErrorBanner message={interrupted} />}
            {conflict && <ConflictNotice {...conflict} />}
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
                  {outOfDate && <span className="mf-disclosure__meta" role="status">Updating…</span>}
                  <Button variant="outline" size="sm" onClick={() => setPreviewExpanded((v) => !v)}>
                    {previewExpanded ? "Hide preview" : "Preview"}
                  </Button>
                </div>

                {previewExpanded && (
                  <pre className={cx("mf-preview-box", outOfDate && "mf-preview-box--stale")} data-testid="context-preview-body">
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

                <div className="mf-note-box">
                  <div className="mf-note-box__label">Summary (optional)</div>
                  <TextField
                    ref={noteRef}
                    draftKey={draftKey}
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
                    This comment will contain prompts, code snippets, briefs and Q&amp;A from your authoring sessions. Anyone who can see this PR can read it.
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
