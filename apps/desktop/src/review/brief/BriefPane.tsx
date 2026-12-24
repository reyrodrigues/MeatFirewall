import { memo, useEffect, useRef, useState } from "react"
import type { Brief, BriefsState, BriefStep, PRView } from "@meatfirewall/shared"
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  MarkdownView,
  NoticeBanner,
  SeverityPill,
  StatusPill,
  cx,
  type SeverityLevel,
} from "../../components/index.ts"
import { WalkthroughSteps } from "./WalkthroughSteps.tsx"
import "./brief.css"

export type RemoteContextSummary = NonNullable<PRView["remoteContext"]>

export interface BriefPaneProps {
  /** Active brief (file brief, or chunk brief when reviewing a large file chunk). */
  brief?: Brief | null
  /** PR-level brief job status (`idle` | `running` | `done` | `error`). */
  briefsStatus?: BriefsState["status"]
  /** Overall brief progress while running. */
  progress?: { done: number; total: number }
  /** PR-level brief error message (fallback when `brief?.error` is absent). */
  briefsError?: string | null
  /** Active chunk index (0-based) for large files (>1,000 changed lines). */
  chunkIndex?: number
  /** True while the active chunk brief is being fetched/generated. */
  chunkLoading?: boolean
  /** Error message if loading the active chunk brief failed. */
  chunkError?: string | null
  /** Author's imported review context metadata, if this PR uses imported context. */
  remoteContext?: RemoteContextSummary | null
  /** The pull request came with no sessions and nothing from its author: a change can only match its description. */
  withoutContext?: boolean
  /** 0-based active step index, synced with autopilot & manual selection. */
  activeStepIndex?: number
  /** Called when the user clicks a walkthrough step. */
  onSelectStep?: (stepIndex: number, step: BriefStep) => void
  /** Called when the user clicks a concern that has a place in the diff. */
  onSelectConcern?: (index: number, rows: BriefStep["rows"]) => void
  /** The concern whose lines are marked in the diff. */
  activeConcern?: number | null
  /** No reviewer model is chosen, so generating starts with choosing one. */
  noModel?: boolean
  /** True until the PR's briefs have been read for the first time. */
  loading?: boolean
  /** Called after the person confirms "Re-brief all" (`briefs.start({ prId, force: true })`). */
  onRebrief?: () => void
  /** Called when the user clicks Retry on a failed brief or chunk brief. Must not force. */
  onRetry?: () => void
  /** Called by "Generate brief". Defaults to `onRetry`. Must not force. */
  onGenerate?: () => void
  /** Opens verified https:// links outside the app (pass Tauri opener in shell). */
  onOpenExternalUrl?: (url: string) => void
  className?: string
}

/** In place of "As asked": nobody knows what was asked. */
const DESCRIBED: Partial<Record<Brief["intent"], string>> = {
  matches: "As described",
  partial: "Partly as described",
  diverges: "Not as described",
}

function clampSeverity(n: number): SeverityLevel {
  if (n <= 0) return 0
  if (n >= 5) return 5
  return n as SeverityLevel
}

const WarningIcon = () => (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinejoin="round"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M12 9v4.5m0 3.5h.01M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
  </svg>
)

export const BriefPane = memo(function BriefPane({
  brief,
  briefsStatus = "idle",
  progress,
  briefsError,
  chunkIndex,
  chunkLoading = false,
  chunkError,
  remoteContext,
  withoutContext = false,
  activeStepIndex = 0,
  onSelectStep,
  onSelectConcern,
  activeConcern = null,
  onRebrief,
  onRetry,
  onGenerate,
  noModel = false,
  loading = false,
  onOpenExternalUrl,
  className,
}: BriefPaneProps) {
  const [confirming, setConfirming] = useState(false)
  const rebriefRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const wasConfirming = useRef(false)
  useEffect(() => {
    if (confirming) cancelRef.current?.focus()
    else if (wasConfirming.current) rebriefRef.current?.focus()
    wasConfirming.current = confirming
  }, [confirming])
  const generate = onGenerate ?? onRetry
  // §7.1 departure: "What changed" is collapsed by default. Reset when switching files/chunks.
  const [whatOpen, setWhatOpen] = useState(false)
  useEffect(() => {
    setWhatOpen(false)
  }, [brief?.path, brief?.chunkIndex, chunkIndex])

  const effectiveChunkIndex = brief?.chunkIndex ?? chunkIndex
  const isChunk = effectiveChunkIndex !== undefined
  const isRunning = briefsStatus === "running" || chunkLoading
  const errorMessage = chunkError ?? brief?.error ?? (!brief && !isRunning ? briefsError : null)

  // Its tab shows the name; this is for assistive tech.
  const heading = isChunk ? `Brief of chunk ${effectiveChunkIndex + 1}` : "Brief"

  return (
    <section className={cx("mfb-pane", className)} aria-label={heading}>
      {brief && !brief.error && (
        <div className="mfb-head">
          <SeverityPill severity={clampSeverity(brief.severity)} />
          <StatusPill status={brief.intent} label={withoutContext ? DESCRIBED[brief.intent] : undefined} />
          {brief.origin === "imported" && (
            <Badge variant="blue" title={brief.importedFrom ?? "Reused from the author's review context"}>
              {remoteContext ? `From @${remoteContext.author}` : "From the author"}
            </Badge>
          )}
        </div>
      )}

      {/* Error state (§7.2) */}
      {errorMessage ? (
        <div className="mfb-body">
          <ErrorBanner
            title={isChunk ? `Chunk ${effectiveChunkIndex + 1} brief failed` : "Brief failed"}
            message={errorMessage}
            onRetry={onRetry}
            retryLabel="Retry"
          />
        </div>
      ) : !brief && loading && !isRunning ? (
        <div className="mfb-loading" role="status">
          Loading brief…
        </div>
      ) : !brief && isRunning ? (
        /* Loading / pending brief state */
        <div className="mfb-loading" role="status" aria-live="polite">
          <div className="mfb-loading__row">
            <span>{isChunk ? `Writing the brief of chunk ${effectiveChunkIndex + 1}…` : "Writing briefs…"}</span>
            {progress && progress.total > 0 && !isChunk && (
              <span className="mfb-loading__count">
                {progress.done} / {progress.total}
              </span>
            )}
          </div>
          <div
            className="mfb-progress-track"
            role="progressbar"
            aria-label="Brief generation progress"
            aria-valuemin={0}
            aria-valuemax={progress?.total ?? 100}
            aria-valuenow={progress?.done ?? 0}
          >
            <div
              className="mfb-progress-fill"
              style={{
                width:
                  progress && progress.total > 0 && !isChunk
                    ? `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%`
                    : "35%",
              }}
            />
          </div>
        </div>
      ) : !brief ? (
        /* Empty / idle state */
        <div className="mfb-body">
          <EmptyState
            title="No brief yet"
            description={
              noModel
                ? "Briefs and chat need a model. You can review without one."
                : "A brief says why this file changed and what to check."
            }
            actions={
              generate ? (
                <Button variant="primary" size="sm" onClick={generate}>
                  {noModel ? "Choose a model" : "Generate brief"}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        /* Loaded brief */
        <div className="mfb-body">
          {/* §7.1 departure: brief's title as the lead line */}
          {brief.title && <h3 className="mfb-title">{brief.title}</h3>}

          {brief.lowTouch && (
            <NoticeBanner variant="info">
              No review needed{brief.lowTouchReason ? `: ${brief.lowTouchReason}` : ""}. Autopilot skips this file.
            </NoticeBanner>
          )}

          {/* §7.1 departure: "What changed" as a collapsed section */}
          {brief.what && (
            <div className="mfb-what">
              <button type="button" className="mfb-what__toggle" aria-expanded={whatOpen} onClick={() => setWhatOpen((o) => !o)}>
                <svg
                  className={cx("mfb-what__chev", whatOpen && "mfb-what__chev--open")}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="m9 6 6 6-6 6" />
                </svg>
                <span>What changed</span>
              </button>
              {whatOpen && (
                <div className="mfb-what__content">
                  {brief.origin === "imported" ? (
                    <p className="mfc-plain">{brief.what}</p>
                  ) : (
                    <MarkdownView content={brief.what} onOpenExternalUrl={onOpenExternalUrl} />
                  )}
                </div>
              )}
            </div>
          )}

          {/* "Why" explanation */}
          {brief.why && (
            <div className="mfb-why">
              <h4 className="mfb-section-label">{isChunk ? "Why this chunk changed" : "Why this changed"}</h4>
              {brief.origin === "imported" ? (
                <p className="mfc-plain">{brief.why}</p>
              ) : (
                <MarkdownView content={brief.why} onOpenExternalUrl={onOpenExternalUrl} />
              )}
            </div>
          )}

          {/* Concerns list */}
          {brief.concerns.length > 0 && (
            <section className="mfb-concerns" aria-label="Concerns">
              <h4 className="mfb-concerns__head">
                <WarningIcon />
                {brief.concerns.length === 1 ? "1 concern to check" : `${brief.concerns.length} concerns to check`}
              </h4>
              {brief.concerns.map((concern, idx) => {
                const rows = brief.concernRows?.[idx]
                const place = onSelectConcern && rows?.length ? () => onSelectConcern(idx, rows) : undefined
                return (
                  <div
                    key={idx}
                    className={cx("mfb-concern", place && "mfb-concern--placed", activeConcern === idx && "mfb-concern--active")}
                    // The button inside does it by keyboard. Links in the text and selecting it still work.
                    onClick={(e) => !(e.target as Element).closest("a, button") && !window.getSelection()?.toString() && place?.()}
                  >
                    {brief.origin === "imported" ? (
                      <p className="mfc-plain">{concern}</p>
                    ) : (
                      <MarkdownView content={concern} onOpenExternalUrl={onOpenExternalUrl} />
                    )}
                    {place && (
                      <button
                        type="button"
                        className="mfb-concern__show"
                        aria-label={`Show concern ${idx + 1} in the diff`}
                        onClick={place}
                      >
                        Show in the diff
                      </button>
                    )}
                  </div>
                )
              })}
            </section>
          )}

          {/* Guesses, each with the comment it goes by, so that nobody is taken to have said them. */}
          {Boolean(brief.remarks?.length) && (
            <section className="mfb-concerns" aria-label="What colleagues might say">
              <h4 className="mfb-section-label">What colleagues might say</h4>
              {brief.remarks!.map((r, i) => {
                // After the concerns, whose places in the diff are marked the same way.
                const at = brief.concerns.length + i
                return (
                  <div key={i} className={cx("mfb-remark", activeConcern === at && "mfb-remark--active")}>
                    <p className="mfc-plain">
                      <Badge>@{r.author} might say</Badge> {r.text}
                    </p>
                    <p className="mfb-remark__said" title={r.said}>
                      Said before: {r.said}
                    </p>
                    <div className="mfb-remark__links">
                      {onSelectConcern && r.rows.length > 0 && (
                        <button
                          type="button"
                          className="mfb-concern__show"
                          aria-label={`Show what @${r.author} might say in the diff`}
                          onClick={() => onSelectConcern(at, r.rows)}
                        >
                          Show in the diff
                        </button>
                      )}
                      {onOpenExternalUrl && (
                        <button
                          type="button"
                          className="mfb-concern__show"
                          aria-label={`Open the earlier comment by @${r.author}`}
                          onClick={() => onOpenExternalUrl(r.url)}
                        >
                          Earlier comment
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </section>
          )}

          {/* Walkthrough steps (§5.1, §6 #15) */}
          {brief.steps.length > 0 && (
            <div>
              <h4 className="mfb-section-label">What it does, step by step</h4>
              <WalkthroughSteps
                steps={brief.steps}
                activeStepIndex={activeConcern === null ? activeStepIndex : -1}
                onSelectStep={onSelectStep}
              />
            </div>
          )}

          {(brief.model || onRebrief) && (
            <div className="mfb-foot">
              {brief.model && <p className="mfb-by">Written by {brief.model}</p>}
              {onRebrief && (
                <Button
                  ref={rebriefRef}
                  variant="ghost"
                  size="sm"
                  loading={briefsStatus === "running"}
                  disabled={isRunning}
                  onClick={() => setConfirming(true)}
                  aria-expanded={confirming}
                  title="Brief every file in this PR again"
                  aria-label="Re-brief every file"
                >
                  Re-brief all
                </Button>
              )}
            </div>
          )}

          {confirming && onRebrief && (
            <div
              className="mfb-confirm"
              role="group"
              aria-label="Confirm re-brief"
              onKeyDown={(e) => {
                if (e.key === "Escape") setConfirming(false)
              }}
            >
              <p>
                Re-brief all {progress && progress.total > 0 ? `${progress.total} files` : "files"}? You pay for each one again, and briefs
                from the author are replaced.
              </p>
              <div className="mfb-confirm__actions">
                <Button ref={cancelRef} variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setConfirming(false)
                    onRebrief()
                  }}
                >
                  Re-brief all files
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
})
