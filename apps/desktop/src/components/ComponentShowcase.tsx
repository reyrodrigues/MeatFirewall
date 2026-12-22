import { useState } from "react"
import { Badge, Chip, DiffStats, Pill, SessionCountBadge, SeverityDot, SeverityPill, StatusPill, type SeverityLevel } from "./Badge"
import { Button, IconButton, SegmentedControl, SplitButton } from "./Button"
import { Checkbox, FieldRow, RadioGroup, Stepper, Toggle } from "./Controls"
import { EmptyState, ErrorBanner, NoticeBanner } from "./Feedback"
import { Input, SearchInput, Select, Textarea } from "./Input"
import { Logo } from "./Logo"
import { MarkdownView } from "./MarkdownView"
import { Modal } from "./Modal"
import { SidebarNav, Tabs } from "./Navigation"
import { Popover } from "./Popover"
import { Kbd, Tooltip } from "./Tooltip"

const TOKEN_SWATCHES = [
  { name: "--bg", value: "#0c0c0b" },
  { name: "--bg-elev", value: "#111110" },
  { name: "--panel", value: "#151514" },
  { name: "--surface", value: "#1f1e1c" },
  { name: "--surface-2", value: "#272524" },
  { name: "--border-strong", value: "#3a3834" },
  { name: "--text", value: "#eeece8" },
  { name: "--muted", value: "#918d85" },
  { name: "--accent", value: "#e2995b" },
  { name: "--green", value: "#67c08d" },
  { name: "--red", value: "#e2766a" },
  { name: "--blue", value: "#79aee8" },
  { name: "--yellow", value: "#d9b25f" },
] as const

const SEVERITIES: ReadonlyArray<SeverityLevel> = [0, 1, 2, 3, 4, 5]

const SAMPLE_MARKDOWN = `### Why this changed

Added exponential backoff with jitter in \`src/retry.ts\`.

- Valid external link: [GitHub Docs](https://docs.github.com/en/pull-requests)
- Blocked HTTP link: [Insecure Link](http://example.com/bad)
- Blocked JS link: [Click me](javascript:alert(1))
- Blocked remote image: ![tracker pixel](https://evil.example/pixel.png)
`

/**
 * Self-contained component & token gallery for visual inspection and Playwright verification.
 */
export function ComponentShowcase() {
  const [effort, setEffort] = useState("high")
  const [search, setSearch] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [summary, setSummary] = useState("All non-low-touch files approved; 3 pure-move files skipped.")
  const [host, setHost] = useState("anthropic")
  const [cloudBackup, setCloudBackup] = useState(false)
  const [autoBrief, setAutoBrief] = useState(true)
  const [publishMode, setPublishMode] = useState("comment")
  const [parallelCalls, setParallelCalls] = useState(3)
  const [modalOpen, setModalOpen] = useState(false)
  const [navId, setNavId] = useState("models")
  const [showError, setShowError] = useState(true)

  return (
    <div className="mf-showcase" data-testid="component-showcase">
      <header className="block">
        <div className="block-head">
          <Logo />
          <h3>MeatFirewall Component Showcase</h3>
          <span className="sub">WP 0C · Dark theme tokens &amp; primitives</span>
          <span className="spacer" />
          <StatusPill status="reviewing" />
        </div>
      </header>

      <section className="block" aria-label="Design tokens">
        <div className="block-head">
          <h3>Design Tokens</h3>
          <span className="sub">Ported from docs/design/styles.css</span>
        </div>
        <div className="mf-showcase__grid">
          {TOKEN_SWATCHES.map((swatch) => (
            <div key={swatch.name} className="mf-swatch">
              <span className="mf-swatch__chip" style={{ background: `var(${swatch.name})` }} />
              <div>
                <div className="mono" style={{ fontSize: 11 }}>{swatch.name}</div>
                <div className="muted mono" style={{ fontSize: 11 }}>{swatch.value}</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="block" aria-label="Buttons and segmented controls">
        <div className="block-head">
          <h3>Buttons &amp; Segmented Controls</h3>
        </div>
        <div className="mf-showcase__row">
          <Button variant="primary">Continue</Button>
          <Button variant="secondary">Test</Button>
          <Button variant="outline">Add PR</Button>
          <Button variant="ghost">Refresh</Button>
          <Button variant="approve">Approve</Button>
          <Button variant="danger">Changes</Button>
          <Button variant="primary" size="sm">Small</Button>
          <Button variant="primary" size="lg">Large</Button>
          <Button disabled>Disabled</Button>
          <IconButton aria-label="Settings" subtle>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
            </svg>
          </IconButton>
          <SplitButton
            variant="primary"
            label="Publish"
            onPrimaryClick={() => setModalOpen(true)}
            onMenuClick={() => setModalOpen(true)}
          />
          <SegmentedControl
            aria-label="Effort level"
            value={effort}
            onChange={setEffort}
            options={[
              { value: "low", label: "Low" },
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
            ]}
          />
        </div>
      </section>

      <section className="block" aria-label="Badges, severity pills, and diff stats">
        <div className="block-head">
          <h3>Badges, Severity Pills, Session Counts &amp; Diff Stats</h3>
        </div>
        <div className="mf-showcase__row">
          {SEVERITIES.map((sev) => (
            <SeverityPill key={sev} severity={sev} />
          ))}
        </div>
        <div className="mf-showcase__row">
          {SEVERITIES.map((sev) => (
            <SeverityDot key={sev} severity={sev} />
          ))}
          <SessionCountBadge count={0} />
          <SessionCountBadge count={1} />
          <SessionCountBadge count={2} />
          <DiffStats additions={1284} deletions={312} />
          <DiffStats additions={84} deletions={22} size="md" />
        </div>
        <div className="mf-showcase__row">
          <Badge>200k</Badge>
          <Badge variant="amber">Reviewer</Badge>
          <Badge variant="green">Connected</Badge>
          <Badge variant="blue">Effort</Badge>
          <Badge variant="red">Stale</Badge>
          <StatusPill status="matches" />
          <StatusPill status="external" />
          <StatusPill status="diverges" />
          <Pill variant="warn">Large file · 1,240 changed lines</Pill>
          <Chip>Claude · ses_d66f… · 4 edits</Chip>
          <Chip dotColor="blue" imported>@dana · Claude · imported</Chip>
        </div>
      </section>

      <section className="block" aria-label="Form controls">
        <div className="block-head">
          <h3>Inputs, Selects &amp; Controls</h3>
        </div>
        <div className="settings-section">
          <div className="settings-section">
            <SearchInput
              aria-label="Filter models"
              placeholder="Filter models…"
              value={search}
              onValueChange={setSearch}
              shortcut="⌘F"
            />
            <Input
              label="API Key"
              type="password"
              placeholder="sk-ant-…"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              help="Stored in the macOS Keychain."
            />
            <Select
              label="LLM Host"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              options={[
                { value: "anthropic", label: "Claude (Anthropic)" },
                { value: "openai", label: "OpenAI" },
                { value: "ollama", label: "Local Ollama" },
              ]}
            />
            <Textarea
              label="Summary (optional)"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              rows={3}
            />
          </div>
          <div className="settings-section">
            <FieldRow
              label="Brief the files when a PR is opened"
              help="Capturing a PR never spends tokens."
            >
              <Toggle
                aria-label="Brief the files when a PR is opened"
                checked={autoBrief}
                onChange={setAutoBrief}
              />
            </FieldRow>
            <FieldRow
              label="Parallel brief calls"
              help="Files briefed at the same time."
            >
              <Stepper
                aria-label="Parallel brief calls"
                value={parallelCalls}
                onChange={setParallelCalls}
                min={1}
                max={8}
              />
            </FieldRow>
            <RadioGroup
              aria-label="Publish target"
              value={publishMode}
              onChange={setPublishMode}
              options={[
                {
                  value: "comment",
                  title: "Post to this PR as a resolved comment",
                  description: "Updates the existing MeatFirewall context comment and resolves it.",
                },
                {
                  value: "draft",
                  title: "Keep local only",
                  description: "Do not post to GitHub yet.",
                },
              ]}
            />
            <Checkbox
              card
              checked={cloudBackup}
              onChange={setCloudBackup}
              label="Also store full context in MeatFirewall Cloud"
              description="Keeps the untrimmed snapshot and adds a token link."
            />
          </div>
        </div>
      </section>

      <section className="block" aria-label="Overlays, tooltips, and shortcuts">
        <div className="block-head">
          <h3>Modal, Popover, Tooltip &amp; Kbd</h3>
        </div>
        <div className="mf-showcase__row">
          <Button variant="primary" onClick={() => setModalOpen(true)}>
            Open Publish Dialog
          </Button>
          <Popover
            aria-label="Quick model picker"
            trigger={({ toggle, ...aria }) => (
              <Button variant="outline" onClick={toggle} {...aria}>
                Open Popover
              </Button>
            )}
          >
            {({ close }) => (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: 4 }}>
                <div className="muted" style={{ fontSize: 11 }}>Quick actions</div>
                <Button variant="ghost" size="sm" onClick={close}>Switch reviewer model</Button>
                <Button variant="ghost" size="sm" onClick={close}>Re-brief current file</Button>
              </div>
            )}
          </Popover>
          <Tooltip content="Open review window" shortcut="⌘⇧M">
            <Button variant="ghost">Hover or focus me</Button>
          </Tooltip>
          <Kbd keys={["⌘", "⇧", "M"]} />
          <Kbd keys="⌘," />
          <Kbd keys="⌘N" />
          <Kbd keys="⌘F" />
        </div>
      </section>

      <section className="block" aria-label="Feedback banners and empty states">
        <div className="block-head">
          <h3>Feedback: Banners &amp; Empty State</h3>
        </div>
        <NoticeBanner variant="info" title="Using @dana's review context">
          — imported from a resolved PR comment. 5 briefs matched by diff hash and were reused.
        </NoticeBanner>
        <NoticeBanner variant="warn" title="Diff changed since your verdict">
          — new commits arrived on this branch. Please re-verify before publishing.
        </NoticeBanner>
        {showError && (
          <ErrorBanner
            title="Brief failed:"
            message="Provider returned HTTP 429 rate limit exceeded."
            code="LLM_RATE_LIMITED"
            onRetry={() => setShowError(true)}
            onDismiss={() => setShowError(false)}
          />
        )}
        <EmptyState
          icon={
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="6" cy="5" r="2" />
              <circle cx="6" cy="19" r="2" />
              <circle cx="18" cy="19" r="2" />
              <path d="M6 7v10M18 17V9a4 4 0 0 0-4-4h-3" />
            </svg>
          }
          title="No pull requests yet"
          description="Run gh pr create in an agent session, or paste a GitHub pull request URL to start reviewing."
          actions={<Button variant="primary">Add PR</Button>}
        />
      </section>

      <section className="block" aria-label="Navigation">
        <div className="block-head">
          <h3>Tabs &amp; SidebarNav</h3>
        </div>
        <div style={{ display: "flex", gap: 20, alignItems: "flex-start" }}>
          <SidebarNav
            title="MeatFirewall"
            activeId={navId}
            onSelect={setNavId}
            items={[
              { id: "models", label: "Models" },
              { id: "review", label: "Review" },
              { id: "agents", label: "Agents", badge: <Badge variant="green">3</Badge> },
              { id: "privacy", label: "Data & Privacy" },
            ]}
            footer="MeatFirewall 1.0.0 · macOS"
          />
          <div style={{ flex: 1 }}>
            <Tabs
              aria-label="Inspect tabs"
              items={[
                { id: "overview", label: "Overview", content: <p className="muted">Active sidebar section: <b>{navId}</b></p> },
                { id: "markdown", label: "Sanitized Markdown", content: <MarkdownView content={SAMPLE_MARKDOWN} /> },
              ]}
            />
          </div>
        </div>
      </section>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        size="wide"
        title="Upload context for your colleagues"
        description="This posts one comment to the pull request, already resolved. It does not approve anything."
        footer={
          <>
            <Button onClick={() => setModalOpen(false)}>Cancel</Button>
            <span className="spacer" />
            <span className="muted" style={{ fontSize: 11 }}>Nothing is sent until you press upload</span>
            <Button variant="primary" size="lg" onClick={() => setModalOpen(false)}>
              Upload context
            </Button>
          </>
        }
      >
        <NoticeBanner variant="good" title="Secret scan passed">
          No API keys or tokens detected in the payload.
        </NoticeBanner>
      </Modal>
    </div>
  )
}
