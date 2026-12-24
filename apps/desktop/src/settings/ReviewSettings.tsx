import { useRef, useState } from "react"
import { defaultSettings } from "@meatfirewall/shared"
import { Badge, Button, Disclosure, ErrorBanner, FieldRow, NoticeBanner, Stepper, Toggle } from "../components/index.ts"
import { TextField, type TextFieldHandle } from "../review/chat/index.ts"
import { PeerReviews } from "./PeerReviews.tsx"
import type { SettingsCapabilities } from "./types.ts"
import { useSettings } from "./useSettings.ts"

/** What most people skim: matched as in .gitignore. An offer, not a default, since a lockfile can hide a bad package. */
const COMMON_PATTERNS = ["*.lock", "package-lock.json", "pnpm-lock.yaml", "go.sum", "*.snap", "*.min.js", "*.min.css", "*.generated.*"]

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`
}

export interface ReviewSettingsProps {
  capabilities?: SettingsCapabilities
}

export function ReviewSettings({ capabilities = {} }: ReviewSettingsProps) {
  const { settings, saving, saved, error, update, retry } = useSettings()
  const notify = capabilities.captureNotifications || capabilities.briefNotifications
  const patternFieldRef = useRef<TextFieldHandle>(null)
  const [patternDraft, setPatternDraft] = useState("")
  const [patternNotice, setPatternNotice] = useState<string | null>(null)

  if (!settings) {
    return (
      <section className="settings-section" aria-label="Review settings">
        <div className="page-head">
          <h1>Review</h1>
          {!error && <p>Loading…</p>}
        </div>
        {error && <ErrorBanner title="Could not load review settings" message={error.message} onRetry={() => void retry()} />}
      </section>
    )
  }

  const { autopilot, lowTouchPatterns, notifications } = settings

  const updateAutopilot = (patch: Partial<typeof autopilot>) => {
    void update((prev) => ({ autopilot: { ...prev.autopilot, ...patch } }))
  }

  const updateNotifications = (patch: Partial<typeof notifications>) => {
    void update((prev) => ({ notifications: { ...prev.notifications, ...patch } }))
  }

  const handleAddPattern = (raw?: string) => {
    const value = (raw ?? patternFieldRef.current?.getValue() ?? patternDraft).trim()
    if (!value) return
    if (lowTouchPatterns.includes(value)) {
      setPatternNotice(`Pattern "${value}" is already in the list.`)
      return
    }
    setPatternNotice(null)
    patternFieldRef.current?.clear()
    setPatternDraft("")
    void update((prev) => ({ lowTouchPatterns: [...prev.lowTouchPatterns, value] }))
  }

  const handleAddCommon = () => {
    setPatternNotice(null)
    void update((prev) => ({ lowTouchPatterns: [...new Set([...prev.lowTouchPatterns, ...COMMON_PATTERNS])] }))
  }

  const handleRemovePattern = (pattern: string) => {
    setPatternNotice(null)
    void update((prev) => ({ lowTouchPatterns: prev.lowTouchPatterns.filter((p) => p !== pattern) }))
  }

  const handleResetAutopilot = () => {
    // The times only: whether to use it is not a time.
    updateAutopilot({ ...defaultSettings().autopilot, enabled: autopilot.enabled })
  }

  return (
    <section className="settings-section" aria-label="Review settings">
      <div className="page-head">
        <h1>Review</h1>
      </div>

      {error && (
        <ErrorBanner
          title="Could not save review settings"
          message={error.message}
          code={error.code}
          onRetry={() => void retry()}
        />
      )}

      <div className="block">
        <div className="block-head">
          <h3>Autopilot</h3>
          <span className="spacer" />
          {saving ? (
            <Badge variant="amber">Saving…</Badge>
          ) : saved ? (
            <Badge variant="green" className="mf-saved">Saved</Badge>
          ) : null}
          {autopilot.enabled && (
            <Button variant="ghost" size="sm" onClick={handleResetAutopilot} disabled={saving}>
              Reset to defaults
            </Button>
          )}
        </div>

        <FieldRow
          label="Use autopilot"
          help="Off hides its bar and turns its keys off."
        >
          <Toggle
            aria-label="Use autopilot"
            checked={autopilot.enabled}
            onChange={(enabled) => updateAutopilot({ enabled })}
          />
        </FieldRow>

        {autopilot.enabled && <>
        <FieldRow
          label="Base time per file"
          help="Autopilot pauses while you chat or decide."
        >
          <Stepper
            aria-label="Base time per file"
            value={autopilot.baseSeconds}
            min={5}
            max={120}
            step={5}
            formatValue={formatDuration}
            onChange={(baseSeconds) => updateAutopilot({ baseSeconds })}
          />
        </FieldRow>

        <FieldRow
          label="Maximum time per file"
        >
          <Stepper
            aria-label="Maximum time per file"
            value={autopilot.maxSeconds}
            min={60}
            max={900}
            step={30}
            formatValue={formatDuration}
            onChange={(maxSeconds) => updateAutopilot({ maxSeconds })}
          />
        </FieldRow>

        <Disclosure summary="Long files">
          <FieldRow
            label="Extra time per changed line"
            help="For lines the base time does not cover."
          >
            <Stepper
              aria-label="Extra time per changed line"
              value={round2(autopilot.perLineSeconds)}
              min={0}
              max={2}
              step={0.05}
              formatValue={(v) => `${round2(v).toFixed(2)}s`}
              onChange={(v) => updateAutopilot({ perLineSeconds: round2(v) })}
            />
          </FieldRow>

          <FieldRow
            label="Lines covered by the base time"
          >
            <Stepper
              aria-label="Lines covered by the base time"
              value={autopilot.lineThreshold}
              min={0}
              max={500}
              step={10}
              formatValue={(v) => `${v} lines`}
              onChange={(lineThreshold) => updateAutopilot({ lineThreshold })}
            />
          </FieldRow>

          <FieldRow
            label="Least time per chunk"
            help="Files over 1,000 changed lines are read in chunks."
          >
            <Stepper
              aria-label="Least time per chunk"
              value={autopilot.chunkMinSeconds}
              min={5}
              max={120}
              step={5}
              formatValue={formatDuration}
              onChange={(chunkMinSeconds) => updateAutopilot({ chunkMinSeconds })}
            />
          </FieldRow>

          <FieldRow
            label="Most time for all chunks"
          >
            <Stepper
              aria-label="Most time for all chunks"
              value={autopilot.chunkMaxSeconds}
              min={120}
              max={3600}
              step={60}
              formatValue={formatDuration}
              onChange={(chunkMaxSeconds) => updateAutopilot({ chunkMaxSeconds })}
            />
          </FieldRow>
        </Disclosure>
        </>}
      </div>

      <div className="block">
        <div className="block-head">
          <h3>Files to skip</h3>
        </div>

        <p className="mf-field-row__help">
          Files that match need no verdict and no brief. Files in .gitignore are normally not in a pull request to begin with.
        </p>

        <div className="settings-inline-form">
          <div className="settings-inline-form__field">
            <TextField
              ref={patternFieldRef}
              draftKey="settings.review.lowTouchPattern"
              aria-label="Pattern for files to skip"
              placeholder="docs/**"
              rows={1}
              maxHeight={60}
              className="settings-textfield"
              onValueChange={setPatternDraft}
              onSubmit={(text) => handleAddPattern(text)}
            />
          </div>
          <Button
            variant="secondary"
            size="md"
            disabled={!patternDraft.trim() || saving}
            onClick={() => handleAddPattern()}
          >
            Add pattern
          </Button>
        </div>

        {COMMON_PATTERNS.some((p) => !lowTouchPatterns.includes(p)) && (
          <div>
            <Button variant="secondary" size="sm" disabled={saving} onClick={handleAddCommon}>
              Skip lockfiles, snapshots and generated files
            </Button>
          </div>
        )}

        {patternNotice && (
          <NoticeBanner variant="warn" onDismiss={() => setPatternNotice(null)}>
            {patternNotice}
          </NoticeBanner>
        )}

        {lowTouchPatterns.length > 0 && (
          <ul className="settings-pattern-list" aria-label="Files to skip">
            {lowTouchPatterns.map((pattern) => (
              <li key={pattern} className="settings-pattern-item">
                <code>{pattern}</code>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove pattern ${pattern}`}
                  onClick={() => handleRemovePattern(pattern)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <PeerReviews />

      {notify && (
        <div className="block">
          <div className="block-head">
            <h3>Notifications</h3>
          </div>

          {capabilities.captureNotifications && (
            <FieldRow label="A pull request arrives">
              <Toggle
                aria-label="Notify when a PR is captured"
                checked={notifications.capture}
                onChange={(capture) => updateNotifications({ capture })}
              />
            </FieldRow>
          )}

          {capabilities.briefNotifications && (
            <FieldRow label="Its briefs are ready">
              <Toggle
                aria-label="Notify when briefs finish"
                checked={notifications.briefsDone}
                onChange={(briefsDone) => updateNotifications({ briefsDone })}
              />
            </FieldRow>
          )}
        </div>
      )}
    </section>
  )
}
