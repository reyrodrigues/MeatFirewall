import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type CoreClient } from "@meatfirewall/shared"
import { onCoreRestarted } from "../../bridge"
import { Button, NoticeBanner, cx } from "../../components"
import type { DraftStore } from "../chat"
import type { Conflict } from "./ConflictNotice"

/** How long typing must pause before the plan/preview is made again. */
const REPLAN_MS = 350

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((id) => b.includes(id))

export interface ShownPreview<T> {
  data: T
  text: string
  keep: string[]
}

export interface UseSubmitPreviewOptions<T> {
  core: CoreClient
  open: boolean
  prId: string
  draftStore: DraftStore
  draftKey: string
  /** Temporarily pause auto-replan and core-restart reloads (e.g. during partial-failure recovery). */
  paused?: boolean
  restartMessage: string
  fetch: (input: { text: string; keep: string[] }) => Promise<T>
  describeChanges: (before: T, after: T) => { changes: string[]; added?: string }
  onReset?: () => void
}

/**
 * Shared state machine for `NormalSubmitDialog` and `SelfReviewPublishDialog`:
 * manages initial draft load, debounced replan on text edits, `keepSecrets` toggle,
 * sequence-guarded async loading, and core-restart conflict detection.
 */
export function useSubmitPreview<T>({
  core,
  open,
  prId,
  draftStore,
  draftKey,
  paused = false,
  restartMessage,
  fetch: fetchFn,
  describeChanges,
  onReset,
}: UseSubmitPreviewOptions<T>) {
  const [shown, setShown] = useState<ShownPreview<T> | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [interrupted, setInterrupted] = useState<string | null>(null)
  const [keepSecrets, setKeepSecrets] = useState<string[]>([])
  const [text, setText] = useState("")
  const [previewExpanded, setPreviewExpanded] = useState(false)

  const shownRef = useRef<ShownPreview<T> | null>(null)
  shownRef.current = shown
  const wanted = useRef({ text, keep: keepSecrets })
  wanted.current = { text, keep: keepSecrets }
  const fetchRef = useRef(fetchFn)
  fetchRef.current = fetchFn
  const describeRef = useRef(describeChanges)
  describeRef.current = describeChanges
  const onResetRef = useRef(onReset)
  onResetRef.current = onReset
  const requestSeq = useRef(0)

  const load = useCallback(async (next: { text: string; keep: string[] } = wanted.current): Promise<T | null> => {
    const seq = ++requestSeq.current
    setLoading(true)
    setError(null)
    try {
      const data = await fetchRef.current(next)
      if (seq !== requestSeq.current) return null
      setShown({ data, text: next.text, keep: next.keep })
      return data
    } catch (err) {
      if (seq === requestSeq.current) setError(toAppError(err).message)
      return null
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [])

  /** Loads again and, when the answer differs from what was on screen, says how. */
  const reload = useCallback(
    async (message: string, always: boolean) => {
      const before = shownRef.current?.data
      const after = await load()
      const diff = before && after ? describeRef.current(before, after) : { changes: [] as string[] }
      if (always || diff.changes.length) setConflict({ message, ...diff })
      if (diff.changes.length) setPreviewExpanded(true)
    },
    [load],
  )

  useEffect(() => {
    if (!open) return
    const draft = draftStore.get(draftKey) ?? ""
    setShown(null)
    setError(null)
    setConflict(null)
    setInterrupted(null)
    setKeepSecrets([])
    setText(draft)
    setPreviewExpanded(false)
    onResetRef.current?.()
    void load({ text: draft, keep: [] })
  }, [open, prId, draftStore, draftKey, load])

  // Refresh the plan/preview shortly after typing stops.
  useEffect(() => {
    if (!open || !shown || paused || text.trim() === shown.text.trim()) return
    const timer = setTimeout(() => void load(), REPLAN_MS)
    return () => clearTimeout(timer)
  }, [open, text, shown, paused, load])

  useEffect(() => {
    if (!open || paused) return
    return onCoreRestarted(core, () => void reload(restartMessage, false))
  }, [core, open, paused, reload, restartMessage])

  const outOfDate = !shown || text.trim() !== shown.text.trim() || !sameIds(keepSecrets, shown.keep)

  const handleToggleKeepSecret = useCallback(
    (secretId: string, keep: boolean) => {
      const next = keep ? [...new Set([...wanted.current.keep, secretId])] : wanted.current.keep.filter((id) => id !== secretId)
      setKeepSecrets(next)
      void load({ text: wanted.current.text, keep: next })
    },
    [load],
  )

  return {
    shown,
    loading,
    error,
    setError,
    conflict,
    setConflict,
    interrupted,
    setInterrupted,
    keepSecrets,
    text,
    setText,
    previewExpanded,
    setPreviewExpanded,
    outOfDate,
    load,
    reload,
    handleToggleKeepSecret,
  }
}

export function UnseenFilesNotice({ files, variant = "banner" }: { files: ReadonlyArray<string>; variant?: "section" | "banner" }) {
  if (files.length === 0) return null
  const heading = `Nobody has read ${files.length === 1 ? "this file" : `these ${files.length} files`}`
  const pronoun = files.length === 1 ? "it" : "them"
  const list = (
    <ul className="mf-list-compact" style={variant === "banner" ? { marginTop: 4 } : undefined}>
      {files.map((path) => (
        <li key={path} className="mono">
          {path}
        </li>
      ))}
    </ul>
  )

  if (variant === "section") {
    return (
      <section className="mf-submit-section mf-submit-section--warn" aria-label="Unseen files">
        <div className="mf-submit-section__head">
          <span>{heading}</span>
        </div>
        <p className="mf-submit-section__desc">
          There is no text to show for {pronoun} (binary or too large). Your review does not cover {pronoun}.
        </p>
        {list}
      </section>
    )
  }

  return (
    <NoticeBanner variant="warn" title={heading}>
      There is no text to show for {pronoun} (binary or too large):
      {list}
    </NoticeBanner>
  )
}

export function PreviewDisclosure({
  label,
  outOfDate,
  expanded,
  onToggle,
  body,
  testId,
}: {
  label: string
  outOfDate: boolean
  expanded: boolean
  onToggle: () => void
  body: string
  testId: string
}) {
  return (
    <>
      <div className="mf-disclosure">
        <span>{label}</span>
        {outOfDate && (
          <span className="mf-disclosure__meta" role="status">
            Updating…
          </span>
        )}
        <span className="mf-disclosure__spacer" />
        <Button variant="outline" size="sm" onClick={onToggle}>
          {expanded ? "Hide preview" : "Preview"}
        </Button>
      </div>

      {expanded && (
        <pre className={cx("mf-preview-box", outOfDate && "mf-preview-box--stale")} data-testid={testId}>
          {body}
        </pre>
      )}
    </>
  )
}
