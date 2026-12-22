import { useEffect, useRef, useState } from "react"
import type { Brief, BriefsState, BriefStep, ModelRef, PRView } from "@meatfirewall/shared"
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  MarkdownView,
  NoticeBanner,
  Pill,
  SeverityPill,
  StatusPill,
  cx,
  type SeverityLevel,
} from "../../components/index.ts"
import { useBriefs, useChunkBrief } from "./useBriefs.ts"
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
  /** The file on screen, also before it has a brief. */
  path?: string
  remoteContext?: RemoteContextSummary | null
  /** 0-based active step index, synced with autopilot & manual selection. */
  activeStepIndex?: number
  /** Called when the user clicks a walkthrough step. */
  onSelectStep?: (stepIndex: number, step: BriefStep) => void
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

function clampSeverity(n: number): SeverityLevel {
  if (n <= 0) return 0
  if (n >= 5) return 5
  return n as SeverityLevel
}

function formatPosted(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
}

export function BriefPane({
  brief,
  briefsStatus = "idle",
  progress,
  briefsError,
  chunkIndex,
  chunkLoading = false,
  chunkError,
  path,
  remoteContext,
  activeStepIndex = 0,
  onSelectStep,
  onRebrief,
  onRetry,
  onGenerate,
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

  const flag = path === undefined ? undefined : remoteContext?.flags?.find((f) => f.path === path)
  const eyebrow = isChunk ? `Brief · Chunk ${effectiveChunkIndex + 1}` : "Brief"

  return (
    <section className={cx("mfb-pane", className)} aria-label={eyebrow}>
      <div className="mfb-head">
        <div className="mfb-head__row">
          <span className="mfb-head__eyebrow">{eyebrow}</span>
          {brief && !brief.error && (
            <>
              <SeverityPill severity={clampSeverity(brief.severity)} compact />
              <StatusPill status={brief.intent} />
            </>
          )}
          <span className="mfb-head__spacer" />
          {brief?.origin === "imported" && (
            <Badge variant="blue" title={brief.importedFrom ?? "Imported from PR context"}>
              Imported
            </Badge>
          )}
          {brief?.model && (
            <Pill
              icon={
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M12 3a6 6 0 0 0-4 10.5V16h8v-2.5A6 6 0 0 0 12 3ZM9 19h6M10 22h4" />
                </svg>
              }
            >
              {brief.model}
            </Pill>
          )}
          {onRebrief && (
            <Button
              ref={rebriefRef}
              variant="ghost"
              size="sm"
              loading={briefsStatus === "running"}
              disabled={isRunning}
              onClick={() => setConfirming(true)}
              aria-expanded={confirming}
              title="Re-brief every file in this PR"
              aria-label="Re-brief every file"
            >
              Re-brief all
            </Button>
          )}
        </div>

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
              Re-brief all {progress && progress.total > 0 ? `${progress.total} files` : "files"}? Every file that is not
              low-touch goes to the reviewer model again, which you pay for, and briefs imported from the author are
              replaced by new ones.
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

        {remoteContext && flag && (
          <div className="mfb-import-banner mfb-import-banner--flag" role="note">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M5 21V4h13l-2.5 4.5L18 13H5" />
            </svg>
            <span>
              <b>@{remoteContext.author} flagged this file</b>
              {flag.note ? `: ${flag.note}` : "."}
            </span>
          </div>
        )}

        {remoteContext?.note && (
          <details className="mfb-author-note">
            <summary>Note from @{remoteContext.author}</summary>
            <p>{remoteContext.note}</p>
          </details>
        )}

        {brief?.origin === "imported" && (
          <div className="mfb-import-banner" role="note">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M12 3v12M7 10l5 5 5-5M4 19h16" />
            </svg>
            <span>
              {remoteContext ? (
                <>
                  <b>Using @{remoteContext.author}&apos;s review context</b>, posted {formatPosted(remoteContext.updatedAt)}.{" "}
                  {remoteContext.reusedBriefs} {remoteContext.reusedBriefs === 1 ? "brief" : "briefs"} reused where the diff is unchanged.
                </>
              ) : (
                <>
                  <b>Imported brief</b> — reused from the author&apos;s published review context.
                </>
              )}
            </span>
          </div>
        )}
      </div>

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
            <span>{isChunk ? `Briefing chunk ${effectiveChunkIndex + 1}…` : "Generating brief…"}</span>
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
            description="Generate a brief to see why this file changed, concerns, and walkthrough steps."
            actions={
              generate ? (
                <Button variant="primary" size="sm" onClick={generate}>
                  Generate brief
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        /* Loaded brief */
        <div className="mfb-body">
          {/* §7.1 departure: brief's title as the lead line */}
          {brief.title && <h2 className="mfb-title">{brief.title}</h2>}

          {brief.lowTouch && (
            <NoticeBanner variant="info">
              {brief.lowTouchReason
                ? `Low-touch file (${brief.lowTouchReason}) — skipped by autopilot.`
                : "Low-touch file — skipped by autopilot."}
            </NoticeBanner>
          )}

          {/* §7.1 departure: "What changed" as a collapsed section */}
          {brief.what && (
            <div className="mfb-what">
              <button
                type="button"
                className="mfb-what__toggle"
                aria-expanded={whatOpen}
                onClick={() => setWhatOpen((o) => !o)}
              >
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
                  <MarkdownView content={brief.what} onOpenExternalUrl={onOpenExternalUrl} />
                </div>
              )}
            </div>
          )}

          {/* "Why" explanation */}
          {brief.why && (
            <div className="mfb-why">
              <div className="mfb-section-label">{isChunk ? "Why this chunk changed" : "Why this changed"}</div>
              <MarkdownView content={brief.why} onOpenExternalUrl={onOpenExternalUrl} />
            </div>
          )}

          {/* Concerns list */}
          {brief.concerns.length > 0 && (
            <div className="mfb-concerns" aria-label="Concerns">
              {brief.concerns.map((concern, idx) => (
                <div key={idx} className="mfb-concern">
                  <span className="mfb-concern__label">Concern:</span>
                  <div>
                    <MarkdownView content={concern} onOpenExternalUrl={onOpenExternalUrl} />
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Walkthrough steps (§5.1, §6 #15) */}
          {brief.steps.length > 0 && (
            <WalkthroughSteps
              steps={brief.steps}
              activeStepIndex={activeStepIndex}
              onSelectStep={onSelectStep}
            />
          )}
        </div>
      )}
    </section>
  )
}

export interface ConnectedBriefPaneProps {
  prId: string | null
  path: string | null
  /** Set for large files (>1,000 changed lines) to show the active chunk brief. */
  chunkIndex?: number
  /** The file's current diff hash. A chunk brief is dropped the moment it changes. */
  diffHash?: string
  model?: ModelRef
  remoteContext?: RemoteContextSummary | null
  activeStepIndex?: number
  onSelectStep?: (stepIndex: number, step: BriefStep) => void
  onOpenExternalUrl?: (url: string) => void
  className?: string
}

/**
 * Core-connected wrapper around `BriefPane` that reads file briefs via `useBriefs`
 * and chunk briefs via `useChunkBrief`, and wires Re-brief / Retry to RPC.
 */
export function ConnectedBriefPane({
  prId,
  path,
  chunkIndex,
  diffHash,
  model,
  remoteContext,
  activeStepIndex = 0,
  onSelectStep,
  onOpenExternalUrl,
  className,
}: ConnectedBriefPaneProps) {
  const { state, briefsByPath, loading, error: briefsErr, loadError, startBriefs, rebrief, refetch } = useBriefs(prId)
  const chunk = useChunkBrief(prId, path, chunkIndex, diffHash)

  const fileBrief = path ? (briefsByPath.get(path) ?? null) : null
  const isChunk = chunkIndex !== undefined
  const activeBrief = isChunk ? chunk.brief : fileBrief
  // Without force, only files with no current brief are briefed: imported and finished ones are kept.
  const generate = () => void (isChunk ? chunk.retry() : startBriefs({ model }))

  return (
    <BriefPane
      key={prId ?? ""}
      brief={activeBrief}
      loading={loading && !state}
      briefsStatus={state?.status ?? "idle"}
      progress={state ? { done: state.done, total: state.total } : undefined}
      briefsError={briefsErr?.message ?? state?.error ?? null}
      chunkIndex={chunkIndex}
      chunkLoading={chunk.loading}
      chunkError={chunk.error?.message ?? null}
      path={path ?? undefined}
      remoteContext={remoteContext}
      activeStepIndex={activeStepIndex}
      onSelectStep={onSelectStep}
      onRebrief={() => void rebrief(model).then(chunk.invalidate)}
      onGenerate={generate}
      onRetry={
        loadError
          ? () => {
              void refetch()
              if (isChunk) void chunk.retry()
            }
          : generate
      }
      onOpenExternalUrl={onOpenExternalUrl}
      className={className}
    />
  )
}
