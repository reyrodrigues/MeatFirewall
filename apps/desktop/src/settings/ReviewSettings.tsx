import { useRef, useState } from "react"
import { defaultSettings } from "@meatfirewall/shared"
import { Badge, Button, ErrorBanner, FieldRow, NoticeBanner, Stepper, Toggle } from "../components/index.ts"
import { TextField, type TextFieldHandle } from "../review/chat/index.ts"
import type { SettingsCapabilities } from "./types.ts"
import { useSettings } from "./useSettings.ts"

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
          {!error && <p>Loading review preferences…</p>}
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

  const handleRemovePattern = (pattern: string) => {
    setPatternNotice(null)
    void update((prev) => ({ lowTouchPatterns: prev.lowTouchPatterns.filter((p) => p !== pattern) }))
  }

  const handleResetAutopilot = () => {
    void update({ autopilot: defaultSettings().autopilot })
  }

  return (
    <section className="settings-section" aria-label="Review settings">
      <div className="page-head">
        <h1>Review</h1>
        <p>Configure autopilot pacing{notify ? ", extra low-touch file patterns, and review notifications" : " and extra low-touch file patterns"}.</p>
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
          <h3>Autopilot timing</h3>
          <span className="sub">Walks files least severe first, pausing on chat or verdicts</span>
          <span className="spacer" />
          {saving ? (
            <Badge variant="amber">Saving…</Badge>
          ) : saved ? (
            <Badge variant="green">Saved</Badge>
          ) : null}
          <Button variant="ghost" size="sm" onClick={handleResetAutopilot} disabled={saving}>
            Reset defaults
          </Button>
        </div>

        <FieldRow
          label="Base time per file"
          help="Minimum duration spent on each normal file before advancing."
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
          label="Extra time per changed line"
          help="Added for each changed line above the line threshold."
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
          label="Changed-line threshold"
          help="Files at or below this count use only the base duration."
        >
          <Stepper
            aria-label="Changed-line threshold"
            value={autopilot.lineThreshold}
            min={0}
            max={500}
            step={10}
            formatValue={(v) => `${v} lines`}
            onChange={(lineThreshold) => updateAutopilot({ lineThreshold })}
          />
        </FieldRow>

        <FieldRow
          label="Maximum time per file"
          help="Cap on autopilot time for a regular file."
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

        <div className="settings-divider" />

        <FieldRow
          label="Large-file chunk minimum"
          help="Minimum time per chunk on files over 1,000 changed lines."
        >
          <Stepper
            aria-label="Large-file chunk minimum"
            value={autopilot.chunkMinSeconds}
            min={5}
            max={120}
            step={5}
            formatValue={formatDuration}
            onChange={(chunkMinSeconds) => updateAutopilot({ chunkMinSeconds })}
          />
        </FieldRow>

        <FieldRow
          label="Large-file chunk maximum"
          help="Total cap across all chunks of a single large file."
        >
          <Stepper
            aria-label="Large-file chunk maximum"
            value={autopilot.chunkMaxSeconds}
            min={120}
            max={3600}
            step={60}
            formatValue={formatDuration}
            onChange={(chunkMaxSeconds) => updateAutopilot({ chunkMaxSeconds })}
          />
        </FieldRow>
      </div>

      <div className="block">
        <div className="block-head">
          <h3>Extra low-touch patterns</h3>
          <span className="sub">{lowTouchPatterns.length} custom</span>
        </div>

        <p className="mf-field-row__help">
          Lockfiles, snapshots, and generated assets are already marked low-touch. Add extra glob patterns to skip during autopilot and sort to the bottom of the file list.
        </p>

        <div className="settings-inline-form">
          <div className="settings-inline-form__field">
            <TextField
              ref={patternFieldRef}
              draftKey="settings.review.lowTouchPattern"
              aria-label="Add low-touch glob pattern"
              placeholder="e.g. **/*.generated.ts or docs/snapshots/**"
              rows={1}
              maxHeight={60}
              className="settings-textfield"
              onValueChange={setPatternDraft}
              onSubmit={(text) => handleAddPattern(text)}
            />
          </div>
          <Button
            variant="primary"
            size="md"
            disabled={!patternDraft.trim() || saving}
            onClick={() => handleAddPattern()}
          >
            Add pattern
          </Button>
        </div>

        {patternNotice && (
          <NoticeBanner variant="warn" onDismiss={() => setPatternNotice(null)}>
            {patternNotice}
          </NoticeBanner>
        )}

        {lowTouchPatterns.length === 0 ? (
          <div className="disclosure">No custom low-touch patterns configured.</div>
        ) : (
          <ul className="settings-pattern-list" aria-label="Configured low-touch patterns">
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

      {notify && (
        <div className="block">
          <div className="block-head">
            <h3>Notifications</h3>
          </div>

          {capabilities.captureNotifications && (
            <FieldRow label="PR captured" help="Show a notification when an agent hook captures a new pull request.">
              <Toggle
                aria-label="Notify when a PR is captured"
                checked={notifications.capture}
                onChange={(capture) => updateNotifications({ capture })}
              />
            </FieldRow>
          )}

          {capabilities.briefNotifications && (
            <FieldRow label="Briefs ready" help="Show a notification when background pre-review briefs finish for a PR.">
              <Toggle
                aria-label="Notify when pre-review briefs finish"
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
