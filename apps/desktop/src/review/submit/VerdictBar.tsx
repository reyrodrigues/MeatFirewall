import { useEffect, useRef, useState } from "react"
import { toAppError, type FileRow, type Verdict } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Badge, Button, ErrorBanner, NoticeBanner, cx } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { computeSubmitReadiness, isVerdictStale } from "./readiness"
import "./submit.css"

export interface SubmitReadinessButtonProps {
  files: ReadonlyArray<FileRow>
  isSelfReview?: boolean
  onOpenSubmit: () => void
  disabled?: boolean
  className?: string
}

/**
 * Submit review trigger button (§5.4).
 * Enabled only once every non-low-touch file has a fresh (non-stale) verdict.
 */
export function SubmitReadinessButton({
  files,
  isSelfReview = false,
  onOpenSubmit,
  disabled = false,
  className,
}: SubmitReadinessButtonProps) {
  const readiness = computeSubmitReadiness(files)
  const canSubmit = !disabled && readiness.ready

  let statusText: string
  if (readiness.ready) {
    if (readiness.changesCount > 0) {
      statusText = `${readiness.changesCount} change ${readiness.changesCount === 1 ? "request" : "requests"} ready`
    } else if (isSelfReview) {
      statusText = "All files approved · ready to publish context"
    } else {
      statusText = "All files approved · ready to submit"
    }
  } else if (readiness.stale.length > 0) {
    statusText = `${readiness.stale.length} ${readiness.stale.length === 1 ? "file" : "files"} changed since verdict`
  } else if (readiness.undecided.length > 0) {
    statusText = `${readiness.undecided.length} ${readiness.undecided.length === 1 ? "file" : "files"} left to review`
  } else {
    statusText = "No files to submit"
  }

  return (
    <div className={cx("mf-submit-bar", className)}>
      <span className="mf-submit-bar__status">{statusText}</span>
      <Button
        variant="primary"
        size="sm"
        disabled={!canSubmit}
        title={canSubmit ? "Open submit preview" : statusText}
        onClick={onOpenSubmit}
      >
        {isSelfReview && readiness.changesCount === 0 ? "Publish context…" : "Submit review…"}
      </Button>
    </div>
  )
}

export interface VerdictBarProps {
  prId: string
  file: FileRow
  /** Diff hash returned by `files.diff` for what is currently on screen. Approve / Request changes stay disabled until present. */
  diffHash?: string
  /** Optional full file list for the PR. When provided, shows progress and the Submit button. */
  files?: ReadonlyArray<FileRow>
  /** Optional override for the "Next:" file indicator. */
  nextPath?: string | null
  isSelfReview?: boolean
  onVerdictChanged?: (verdict: Verdict | null) => void
  onOpenSubmit?: () => void
  /** Notifies parent (e.g. autopilot) when the Request changes composer opens or closes. */
  onRequestChangesOpenChange?: (open: boolean) => void
  draftStore?: DraftStore
  disabled?: boolean
  className?: string
}

/**
 * Per-file verdict controls (§5.4) and inline Request changes composer (§7.2).
 * Always sends `diffHash` to `verdicts.set` so unseen diffs are never approved.
 */
export function VerdictBar({
  prId,
  file,
  diffHash,
  files,
  nextPath,
  isSelfReview = false,
  onVerdictChanged,
  onOpenSubmit,
  onRequestChangesOpenChange,
  draftStore,
  disabled = false,
  className,
}: VerdictBarProps) {
  const core = useCore()
  const fieldRef = useRef<TextFieldHandle>(null)
  const [composerOpen, setComposerOpen] = useState(false)
  const [noteText, setNoteText] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const hasScreenDiffHash = Boolean(diffHash)
  const stale = isVerdictStale(file, diffHash)
  const currentVerdict = file.verdict
  const isFreshApproved = currentVerdict?.verdict === "approved" && !stale
  const isFreshChanges = currentVerdict?.verdict === "changes" && !stale
  const verdictActionsDisabled = disabled || busy || !hasScreenDiffHash

  const readiness = files ? computeSubmitReadiness(files) : null
  const displayNext = nextPath !== undefined ? nextPath : readiness?.nextPath ?? null

  // Close the inline composer if the selected file changes.
  useEffect(() => {
    setComposerOpen(false)
    setError(null)
    onRequestChangesOpenChange?.(false)
  }, [prId, file.path])

  const setComposerVisible = (open: boolean) => {
    setComposerOpen(open)
    setError(null)
    onRequestChangesOpenChange?.(open)
    if (open) {
      queueMicrotask(() => fieldRef.current?.focus())
    }
  }

  const handleApprove = async () => {
    if (!diffHash) return
    setBusy(true)
    setError(null)
    try {
      const res = await core.call("verdicts.set", {
        prId,
        path: file.path,
        diffHash,
        verdict: "approved",
      })
      setComposerVisible(false)
      onVerdictChanged?.(res.verdict)
    } catch (err) {
      setError(toAppError(err).message)
    } finally {
      setBusy(false)
    }
  }

  const handleClear = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await core.call("verdicts.set", {
        prId,
        path: file.path,
        diffHash,
        verdict: "none",
      })
      setComposerVisible(false)
      onVerdictChanged?.(res.verdict)
    } catch (err) {
      setError(toAppError(err).message)
    } finally {
      setBusy(false)
    }
  }

  const handleSubmitChanges = async (rawText?: string) => {
    if (!diffHash) return
    const text = (rawText ?? fieldRef.current?.getValue() ?? noteText).trim()
    if (!text) {
      setError("Add a short note describing the change you want before saving.")
      fieldRef.current?.focus()
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await core.call("verdicts.set", {
        prId,
        path: file.path,
        diffHash,
        verdict: "changes",
        note: text,
      })
      fieldRef.current?.clear()
      setComposerVisible(false)
      onVerdictChanged?.(res.verdict)
    } catch (err) {
      setError(toAppError(err).message)
    } finally {
      setBusy(false)
    }
  }

  const draftKey = `changes:${prId}:${file.path}`
  const existingNote = currentVerdict?.verdict === "changes" ? currentVerdict.note ?? "" : ""

  return (
    <div className={cx("mf-verdicts", className)} data-testid="verdict-bar">
      {readiness && (
        <div className="mf-verdicts__meta">
          <span>
            Reviewed {readiness.decided.length} of {readiness.required.length}
          </span>
          {displayNext && (
            <span className="mf-verdicts__next">
              Next: <span className="mono">{displayNext}</span>
            </span>
          )}
        </div>
      )}

      {stale && (
        <NoticeBanner variant="warn" title="Changed since your verdict">
          This file&apos;s diff changed after you{" "}
          {currentVerdict?.verdict === "changes" ? "requested changes" : "approved it"}. Review the updated diff and give a new verdict.
        </NoticeBanner>
      )}

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {!composerOpen && currentVerdict?.verdict === "changes" && currentVerdict.note && (
        <div className="mf-verdicts__note-preview">
          <span className="mf-verdicts__note-text">{currentVerdict.note}</span>
          <Button
            variant="ghost"
            size="sm"
            disabled={verdictActionsDisabled}
            onClick={() => setComposerVisible(true)}
          >
            Edit
          </Button>
        </div>
      )}

      {composerOpen ? (
        <div className="mf-change-composer" role="region" aria-label="Request changes composer">
          <div className="mf-change-composer__banner">
            <span className="mf-change-composer__banner-title">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span>
                Requesting changes on <code className="mono">{file.path}</code>
              </span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setComposerVisible(false)}
            >
              Cancel
            </Button>
          </div>

          <TextField
            ref={fieldRef}
            draftKey={draftKey}
            store={draftStore}
            initialValue={existingNote}
            className="mf-change-composer__field"
            placeholder="Describe what needs to change in this file…"
            aria-label={`Change request note for ${file.path}`}
            disabled={disabled || busy}
            rows={2}
            maxHeight={160}
            onValueChange={setNoteText}
            onSubmit={(val) => {
              void handleSubmitChanges(val)
            }}
            onEscape={() => {
              setComposerVisible(false)
              return true
            }}
          />

          <div className="mf-change-composer__foot">
            <span className="mf-change-composer__hint">Enter to save · Shift+Enter for newline · Esc to cancel</span>
            <div className="mf-change-composer__actions">
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setComposerVisible(false)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={verdictActionsDisabled || noteText.trim().length === 0}
                onClick={() => void handleSubmitChanges()}
              >
                {busy ? "Saving…" : "Save change request"}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="mf-verdicts__btns">
            <Button
              variant="approve"
              disabled={verdictActionsDisabled}
              aria-pressed={isFreshApproved}
              className={cx(isFreshApproved && "mf-verdicts__btn-active")}
              title={hasScreenDiffHash ? undefined : "Waiting for diff to load"}
              onClick={() => void handleApprove()}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <path d="m5 13 4 4L19 7" />
              </svg>
              {isFreshApproved ? "Approved" : stale && currentVerdict?.verdict === "approved" ? "Re-approve" : "Approve"}
            </Button>
            <Button
              variant="danger"
              disabled={verdictActionsDisabled}
              aria-pressed={isFreshChanges}
              className={cx(isFreshChanges && "mf-verdicts__btn-active")}
              title={hasScreenDiffHash ? undefined : "Waiting for diff to load"}
              onClick={() => setComposerVisible(true)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              {isFreshChanges ? "Changes requested" : "Request changes"}
            </Button>
            {currentVerdict && (
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled || busy}
                aria-label="Clear verdict"
                title="Clear verdict"
                style={{ flex: "none" }}
                onClick={() => void handleClear()}
              >
                Clear
              </Button>
            )}
          </div>
          {!hasScreenDiffHash && (
            <div className="mf-verdicts__meta" data-testid="verdict-loading-diff">
              <span>Loading diff…</span>
            </div>
          )}
        </>
      )}

      {file.lowTouch && (
        <div className="mf-verdicts__file-row">
          <Badge variant="neutral">Low touch</Badge>
          <span>{file.lowTouchReason ?? "Optional — not required to submit"}</span>
        </div>
      )}

      {files && onOpenSubmit && (
        <SubmitReadinessButton
          files={files}
          isSelfReview={isSelfReview}
          onOpenSubmit={onOpenSubmit}
          disabled={disabled || busy}
        />
      )}
    </div>
  )
}
