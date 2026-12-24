import { memo, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react"
import { toAppError, type FileRow, type Verdict } from "@meatfirewall/shared"
import { useCore } from "../../bridge"
import { Button, ErrorBanner, NoticeBanner, cx } from "../../components"
import { TextField, type DraftStore, type TextFieldHandle } from "../chat"
import { submitDrafts } from "./drafts"
import { computeSubmitReadiness, isVerdictStale } from "./readiness"
import { keyLabel } from "../../platform.ts"
import "./submit.css"

export interface SubmitReadinessButtonProps {
  files: ReadonlyArray<FileRow>
  /** The author's first pass: it ends in uploading context, not in a review. */
  isSelfReview?: boolean
  onOpenSubmit: () => void
  /** Given once the review or the context is on GitHub: there is nothing left but to put the pull request away. */
  onClosePr?: () => void
  /** Where the pull request is, in words. */
  host?: string
  disabled?: boolean
  className?: string
}

/**
 * Submit review trigger button (§5.4).
 * Enabled only once every non-low-touch file has a fresh (non-stale) verdict.
 */
export const SubmitReadinessButton = memo(function SubmitReadinessButton({
  files,
  isSelfReview = false,
  onOpenSubmit,
  onClosePr,
  host = "GitHub",
  disabled = false,
  className,
}: SubmitReadinessButtonProps) {
  const readiness = useMemo(() => computeSubmitReadiness(files), [files])
  const canSubmit = !disabled && readiness.ready

  // Beside the button, not only in its tooltip: a grey button has to say what it waits for.
  let statusText: string | null = null
  let blocked: string | undefined
  if (readiness.ready) {
    if (readiness.changesCount > 0) {
      statusText = isSelfReview
        ? `${readiness.changesCount} flagged`
        : `${readiness.changesCount} change ${readiness.changesCount === 1 ? "request" : "requests"}`
    }
  } else if (readiness.stale.length > 0) {
    statusText =
      blocked = `${readiness.stale.length} ${readiness.stale.length === 1 ? "file" : "files"} to ${isSelfReview ? "check" : "review"} again`
  } else if (readiness.undecided.length > 0) {
    statusText =
      blocked = `${readiness.undecided.length} ${readiness.undecided.length === 1 ? "file" : "files"} left to ${isSelfReview ? "check" : "review"} first`
  } else {
    statusText = blocked = "No files to submit"
  }

  // Sent already when it can be put away.
  const finished = readiness.ready && !onClosePr
  const count = readiness.required.length
  return (
    <div className={cx("mf-submit-bar", className)}>
      {finished && (
        <div className="mf-submit-bar__done" role="status">
          <b>
            Well done. {count === 1 ? "The file is" : `All ${count} files are`} {isSelfReview ? "checked" : "reviewed"}
          </b>
          <span>
            {isSelfReview
              ? "Upload the context, and your colleagues see on the pull request why each file changed and what you flagged."
              : readiness.changesCount > 0
                ? `Submit to request changes on ${host}, with your notes. You see it before it is sent.`
                : `Submit to approve it on ${host}. You see it before it is sent.`}
          </span>
        </div>
      )}
      {statusText && <span className="mf-submit-bar__status">{statusText}</span>}
      {onClosePr && (
        <Button size="sm" disabled={disabled} title={`Take it out of your list. Nothing changes on ${host}.`} onClick={onClosePr}>
          Remove from list
        </Button>
      )}
      <Button
        className="mf-submit-bar__go"
        variant="primary"
        size="sm"
        data-voice="open-submit"
        disabled={!canSubmit}
        title={canSubmit ? "Opens a preview first" : blocked}
        onClick={onOpenSubmit}
      >
        {isSelfReview ? "Upload context" : "Submit review"}
      </Button>
    </div>
  )
})

/** An author checks and flags their own files for colleagues. Only someone else approves or requests changes. */
const WORDS = {
  author: {
    approve: "Looks good",
    flag: "Flag for colleagues",
    flagged: "Flagged for colleagues",
    didApprove: "checked it",
    didFlag: "flagged it",
  },
  reviewer: {
    approve: "Approve",
    flag: "Request changes",
    flagged: "Changes requested",
    didApprove: "approved it",
    didFlag: "requested changes",
  },
}

export interface VerdictBarProps {
  prId: string
  /** Where the pull request is, in words. */
  host?: string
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
  onClosePr?: () => void
  /** Notifies parent (e.g. autopilot) when the Request changes composer opens or closes. */
  onRequestChangesOpenChange?: (open: boolean) => void
  draftStore?: DraftStore
  /** The change note's field, for dictating into it. */
  noteRef?: RefObject<TextFieldHandle | null>
  disabled?: boolean
  className?: string
}

/**
 * Per-file verdict controls (§5.4) and inline Request changes composer (§7.2).
 * Always sends `diffHash` to `verdicts.set` so unseen diffs are never approved.
 */
export const VerdictBar = memo(function VerdictBar({
  prId,
  host,
  file,
  diffHash,
  files,
  nextPath,
  isSelfReview = false,
  onVerdictChanged,
  onOpenSubmit,
  onClosePr,
  onRequestChangesOpenChange,
  draftStore = submitDrafts,
  noteRef,
  disabled = false,
  className,
}: VerdictBarProps) {
  const core = useCore()
  const ownRef = useRef<TextFieldHandle>(null)
  const fieldRef = noteRef ?? ownRef
  const approveRef = useRef<HTMLButtonElement>(null)
  const changesRef = useRef<HTMLButtonElement>(null)
  const editRef = useRef<HTMLButtonElement>(null)
  // State is kept per file, so nothing that belongs to one file ever shows under another.
  const key = `${prId}\0${file.path}`
  const shownKey = useRef(key)
  shownKey.current = key
  const [composerKey, setComposerKey] = useState<string | null>(null)
  const [noteText, setNoteText] = useState("")
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null)
  const [confirmUnreadKey, setConfirmUnreadKey] = useState<string | null>(null)
  const opener = useRef<"changes" | "edit">("changes")
  const pendingFocus = useRef<"approve" | "changes" | "edit" | "field" | null>(null)
  const composerOpen = composerKey === key
  const busy = busyKey === key
  const error = failure?.key === key ? failure.message : null
  const unreadChunks =
    file.large && file.progress && file.progress.total > 0 ? Math.max(0, file.progress.total - file.progress.reviewed.length) : 0
  const confirmingUnread = confirmUnreadKey === key && unreadChunks > 0
  const hasScreenDiffHash = Boolean(diffHash)
  const stale = isVerdictStale(file, diffHash)
  const currentVerdict = file.verdict
  const words = WORDS[isSelfReview ? "author" : "reviewer"]
  const isFreshApproved = currentVerdict?.verdict === "approved" && !stale
  const isFreshChanges = currentVerdict?.verdict === "changes" && !stale
  const verdictActionsDisabled = disabled || busy || !hasScreenDiffHash

  const readiness = useMemo(() => (files ? computeSubmitReadiness(files) : null), [files])
  const displayNext = nextPath !== undefined ? nextPath : (readiness?.nextPath ?? null)

  const startOver = useEffectEvent(() => {
    setComposerKey(null)
    setConfirmUnreadKey(null)
    pendingFocus.current = null
    onRequestChangesOpenChange?.(false)
  })
  // Close the inline composer if the selected file changes. Its text stays in the draft store.
  useEffect(() => startOver(), [prId, file.path])

  // Buttons are disabled while saving and replaced while composing, so focus is put back afterwards.
  useEffect(() => {
    const want = pendingFocus.current
    if (!want) return
    const target =
      want === "field" ? null : want === "approve" ? approveRef.current : ((want === "edit" ? editRef.current : null) ?? changesRef.current)
    if (want !== "field" && (!target || target.disabled)) return
    if (want === "field" && busy) return
    pendingFocus.current = null
    // Never take focus from something the person has since moved to.
    if (document.activeElement && document.activeElement !== document.body) return
    if (want === "field") fieldRef.current?.focus()
    else target!.focus()
  })

  const openComposer = (from: "changes" | "edit") => {
    opener.current = from
    setComposerKey(key)
    setFailure(null)
    onRequestChangesOpenChange?.(true)
    queueMicrotask(() => fieldRef.current?.focus())
  }

  const closeComposer = () => {
    setComposerKey(null)
    setFailure(null)
    pendingFocus.current = opener.current
    onRequestChangesOpenChange?.(false)
  }

  /** Saves a verdict. An answer that arrives after the person moved on changes nothing on screen. */
  const save = async (
    input: { verdict: "approved" | "changes" | "none"; note?: string },
    done: (stillShown: boolean) => void,
    failed: () => void,
  ) => {
    setBusyKey(key)
    setFailure(null)
    try {
      const res = await core.call("verdicts.set", { prId, path: file.path, diffHash, ...input })
      const stillShown = shownKey.current === key
      done(stillShown)
      if (stillShown) onVerdictChanged?.(res.verdict)
    } catch (err) {
      setFailure({ key, message: toAppError(err).message })
      if (shownKey.current === key) failed()
    } finally {
      setBusyKey((current) => (current === key ? null : current))
    }
  }

  const afterVerdict = (focus: "approve" | "changes" | "edit") => (stillShown: boolean) => {
    if (!stillShown) return
    setComposerKey(null)
    pendingFocus.current = focus
    onRequestChangesOpenChange?.(false)
  }

  const handleApprove = (confirmed = false) => {
    if (!diffHash) return
    if (unreadChunks > 0 && !confirmed && !confirmingUnread) {
      setConfirmUnreadKey(key)
      return
    }
    setConfirmUnreadKey(null)
    void save({ verdict: "approved" }, afterVerdict("approve"), () => (pendingFocus.current = "approve"))
  }

  const handleClear = () => void save({ verdict: "none" }, afterVerdict("approve"), () => {})

  const handleSubmitChanges = (rawText?: string) => {
    if (!diffHash) return
    const text = (rawText ?? fieldRef.current?.getValue() ?? noteText).trim()
    if (!text) {
      setFailure({
        key,
        message: isSelfReview
          ? "Say what your colleagues should look at before saving."
          : "Add a short note describing the change you want before saving.",
      })
      fieldRef.current?.focus()
      return
    }
    const saved = `changes:${prId}:${file.path}`
    void save(
      { verdict: "changes", note: text },
      (stillShown) => {
        if (stillShown) fieldRef.current?.clear()
        draftStore.remove(saved)
        afterVerdict(opener.current)(stillShown)
      },
      () => (pendingFocus.current = "field"),
    )
  }

  const draftKey = `changes:${prId}:${file.path}`
  const existingNote = currentVerdict?.verdict === "changes" ? (currentVerdict.note ?? "") : ""

  // In the count row, whose height is fixed: in its own row it would push the other buttons from under the pointer.
  const clear = currentVerdict && !composerOpen && (
    <Button
      variant="ghost"
      size="sm"
      disabled={disabled || busy}
      aria-label="Clear verdict"
      data-voice="clear"
      title="Clear verdict"
      style={{ flex: "none" }}
      onClick={() => void handleClear()}
    >
      Clear
    </Button>
  )

  return (
    <div className={cx("mf-verdicts", className)} data-testid="verdict-bar">
      {readiness && (
        <div className="mf-verdicts__meta">
          <span>
            {isSelfReview ? "Checked" : "Reviewed"} {readiness.decided.length} of {readiness.required.length}
          </span>
          {!readiness.ready && displayNext && (
            <span className="mf-verdicts__next">
              Next: <span className="mono">{displayNext}</span>
            </span>
          )}
          {clear}
        </div>
      )}

      {stale && (
        <NoticeBanner variant="warn" title="Changed since you decided">
          You {currentVerdict?.verdict === "changes" ? words.didFlag : words.didApprove} on an older diff.
        </NoticeBanner>
      )}

      {error && <ErrorBanner message={error} onDismiss={() => setFailure(null)} />}

      {confirmingUnread && !composerOpen && (
        <NoticeBanner
          variant="warn"
          title={`${unreadChunks} of ${file.progress!.total} chunks unread`}
          action={
            <div style={{ display: "inline-flex", gap: 6 }}>
              <Button size="sm" variant="ghost" onClick={() => setConfirmUnreadKey(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={() => handleApprove(true)}>
                {isSelfReview ? "Mark checked anyway" : "Approve anyway"}
              </Button>
            </div>
          }
        >
          You have not marked every chunk of this large file as reviewed yet.
        </NoticeBanner>
      )}

      {!composerOpen && currentVerdict?.verdict === "changes" && currentVerdict.note && (
        <div className="mf-verdicts__note-preview">
          <span className="mf-verdicts__note-text">{currentVerdict.note}</span>
          <Button ref={editRef} variant="ghost" size="sm" disabled={verdictActionsDisabled} onClick={() => openComposer("edit")}>
            Edit
          </Button>
        </div>
      )}

      {composerOpen ? (
        <div className="mf-change-composer" role="region" aria-label={`${words.flag} composer`}>
          <div className="mf-change-composer__banner">
            <span className="mf-change-composer__banner-title">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span>
                {isSelfReview ? "A note for your colleagues on" : "Requesting changes on"} <code className="mono">{file.path}</code>
              </span>
            </span>
          </div>

          <TextField
            ref={fieldRef}
            draftKey={draftKey}
            store={draftStore}
            initialValue={existingNote}
            className="mf-change-composer__field"
            placeholder={isSelfReview ? "What should they look at here?" : "Describe what needs to change in this file…"}
            aria-label={`${isSelfReview ? "Note for colleagues" : "Change request note"} for ${file.path}`}
            disabled={disabled || busy}
            rows={2}
            maxHeight={160}
            onValueChange={setNoteText}
            onSubmit={(val) => {
              void handleSubmitChanges(val)
            }}
            onEscape={() => {
              closeComposer()
              return true
            }}
          />

          <div className="mf-change-composer__foot">
            <span className="mf-change-composer__hint">Enter saves, Shift+Enter starts a line</span>
            <div className="mf-change-composer__actions">
              <Button variant="ghost" size="sm" data-voice="cancel-note" disabled={busy} onClick={closeComposer}>
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                data-voice="save-note"
                disabled={verdictActionsDisabled || noteText.trim().length === 0}
                onClick={() => void handleSubmitChanges()}
              >
                {busy ? "Saving…" : isSelfReview ? "Save flag" : "Save change request"}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="mf-verdicts__btns">
            <Button
              ref={approveRef}
              variant="approve"
              data-voice="approve"
              disabled={verdictActionsDisabled}
              aria-pressed={isFreshApproved}
              className={cx(isFreshApproved && "mf-verdicts__btn-active")}
              title={hasScreenDiffHash ? keyLabel("⇧⌘A") : "Waiting for diff to load"}
              onClick={() => void handleApprove()}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <path d="m5 13 4 4L19 7" />
              </svg>
              {isSelfReview
                ? words.approve
                : isFreshApproved
                  ? "Approved"
                  : stale && currentVerdict?.verdict === "approved"
                    ? "Re-approve"
                    : "Approve"}
            </Button>
            <Button
              ref={changesRef}
              data-voice="changes"
              variant="danger"
              disabled={verdictActionsDisabled}
              aria-pressed={isFreshChanges}
              aria-label={isFreshChanges ? words.flagged : words.flag}
              className={cx(isFreshChanges && "mf-verdicts__btn-active")}
              title={hasScreenDiffHash ? (isFreshChanges ? words.flagged : words.flag) : "Waiting for diff to load"}
              onClick={() => openComposer("changes")}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              {isSelfReview ? (isFreshChanges ? "Flagged" : "Flag") : isFreshChanges ? "Requested" : "Request changes"}
            </Button>
            {!readiness && clear}
          </div>
          {!hasScreenDiffHash && (
            <div className="mf-verdicts__meta" data-testid="verdict-loading-diff">
              <span>Loading diff…</span>
            </div>
          )}
        </>
      )}

      {files && onOpenSubmit && (
        <SubmitReadinessButton
          files={files}
          isSelfReview={isSelfReview}
          onOpenSubmit={onOpenSubmit}
          onClosePr={onClosePr}
          host={host}
          disabled={disabled || busy}
        />
      )}
    </div>
  )
})
