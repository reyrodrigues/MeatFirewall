# MeatFirewall Standalone — Tauri Rebuild Plan

Status: planning  
Owner: Rey  
Implementation: Neon + Claude agents  
Goal: replace the OpenCode Desktop plugin with a standalone desktop app that reaches feature parity with the current plugin, adds a real model/settings page, and fixes the text-input problems at the root.

---

## 1. Why rebuild

The OpenCode plugin route has hit a dead end on one hard requirement: typing in text fields inside plugin windows. Three separate fixes (stable keys, per-keystroke redraw signal, separate editor instances) did not make the chat box or model filter accept keystrokes reliably, and the plugin API hides enough of the host's focus/editor behaviour that we cannot debug or test it from here.

A standalone app removes the dependency on OpenCode's plugin runtime entirely:

- **UI is ours.** React + real HTML `<textarea>` / `<input>` in a Tauri webview. No host-owned editors, no undocumented focus routing, testable with Playwright.
- **Reviewer is ours.** The reviewer loop, chat history, streaming, stop/queue and model switching become normal application code rather than an OpenCode agent session.
- **Windows are ours.** The review window is a normal native window; no main-window panel workaround for macOS full screen.
- **Models are configurable.** A first-class Settings page manages providers, keys, model catalogue and the reviewer model instead of borrowing OpenCode's provider config.
- **Still integrates with coding agents.** Claude Code, OpenCode and Antigravity remain capture sources through hooks/plugin shims; they no longer host the UI.

### Success criteria

1. Every item in the parity matrix (§3) works in the standalone app.
2. Typing works in every field on macOS, including the multi-line chat composer, Add PR URL, model filter and settings.
3. A fresh install can be configured end to end (model provider → reviewer model → hooks) without touching a config file.
4. The existing local data in `~/.local/share/meatfirewall/` is imported without loss on first launch.
5. No OpenCode Desktop process is required to review a PR.

### Non-goals for v1

- GitLab / local branch review adapters (keep the adapter seam, don't implement).
- Multi-user realtime collaboration.
- Windows/Linux builds are planned but macOS (arm64) is the first shipping target.
- A hosted MeatFirewall service that users must sign up for. Neon pieces are optional where noted; the app works offline with local data.

---

## 2. Architecture

```
┌──────────────────────────── MeatFirewall.app (Tauri 2) ────────────────────────────┐
│                                                                                    │
│  Rust shell (src-tauri)                                                            │
│   • window + menu + tray + deep links + single instance   • updater               │
│   • spawns / supervises sidecar          • OS keychain (model + gateway secrets)   │
│   • IPC bridge: Tauri commands <-> sidecar JSON-RPC, Tauri events <-> notifications│
│                                                                                    │
│  Webview UI (React 19 + TypeScript + Vite)                                         │
│   • Review window: files │ diff │ brief + chat     • Settings window               │
│   • HTML inputs, virtualization, diff renderer     • no business logic             │
│                                                                                    │
│  Core sidecar (Bun-compiled TypeScript binary, `meatfirewall-core`)                 │
│   • PR registry + SQLite cache            • GitHub via `gh` CLI                    │
│   • transcript parsers + touches          • chunks + pre-review + reviewer loop    │
│   • context comment build/parse           • LLM client (Neon AI Gateway / direct)   │
│   • capture inbox + installers            • SSE streaming to UI via Rust bridge     │
│                                                                                    │
└────────────────────────────────────────────────────────────────────────────────────┘
          │                                    │                               │
   hooks write JSON events            GitHub REST/GraphQL via gh        Neon (optional/cloud)
   (Claude / OpenCode / Antigravity)   PRs, diffs, comments, reviews    AI Gateway, Functions,
                                                                        Postgres, Auth
```

### 2.1 Why a Bun sidecar instead of porting everything to Rust

The existing server half (~3,700 lines in `src/`) already encodes the hard-won domain logic: transcript parsing for three agents, path matching, shell-edit heuristics, chunking with replace-pairs, brief normalization, context-comment encoding/shrinking, GitHub wrappers. Rewriting all of it in Rust is the largest risk to parity and buys nothing user-visible.

- Compile `src/core` with `bun build --compile` into a single binary per target triple and bundle it as a Tauri `externalBin` sidecar.
- Rust owns OS integration (windows, keychain, updater, sidecar lifecycle, notifications). TS owns domain logic and talks to the UI over line-delimited JSON-RPC on stdin/stdout, and emits events (capture, pre-review progress, chat deltas) that Rust forwards as Tauri events.
- No localhost port is needed for UI↔core. Hook capture uses a **file inbox** (`<home>/inbox/*.json`, atomic write + rename), so hooks work when the app is closed; the core drains it on start and watches it while running. Keep the existing localhost intake only as an optional compatibility listener for the OpenCode shim if needed.
- If a module is later found to be hot or security-sensitive, it can move to Rust behind the same JSON-RPC methods without touching the UI.

### 2.2 Repository layout

```
apps/desktop/            Tauri app
  src-tauri/             Rust: main, sidecar, keychain, windows, updater, menu
  src/                   React UI (review, settings, onboarding, components, icons)
  tests/                 Playwright component/E2E tests
packages/core/           Bun sidecar (TypeScript) — starts as a move of src/ with refactors below
  src/github.ts          unchanged wrappers over gh (with cancellation + timeouts)
  src/transcripts.ts     Claude/OpenCode/Antigravity/JSONL parsers
  src/touches.ts, filemap.ts, discover.ts, antigravity.ts, chunks.ts, detect.ts
  src/context.ts         comment build/render/parse/import
  src/llm/               NEW: provider connections, model catalogue, chat/JSON calls, streaming
  src/reviewer.ts        REWRITTEN: own conversation loop (no OpenCode sessions)
  src/prereview.ts       mostly reused; takes llm client instead of ctx.generate
  src/store/             NEW: SQLite schema + migrations + legacy JSON importer
  src/capture/           inbox, hook scripts, installers (Claude, OpenCode, Antigravity)
  src/server.ts          JSON-RPC dispatch + event stream; replaces src/index.ts + rpc.ts
packages/shared/         Shared TypeScript types (PR, Brief, Context, RPC contracts) + zod schemas
packages/neon/           neon.ts, Functions API (Hono), SQL migrations, shared contracts
scripts/                 dev, release, notarize, fixture generation
```

### 2.3 Local storage

Replace flat JSON writes with SQLite (`bun:sqlite`, WAL mode) at `<app-data>/meatfirewall.db`, while keeping the existing on-disk artifacts that hooks/tests rely on.

| Current | New |
|---|---|
| `prs/<id>.json` | `prs` table + `pr_sessions`, `verdicts`, `chunk_progress`, `context_comments` columns/tables |
| `cache/<id>/prereview.json` | `briefs` table keyed `(pr_id, path, diff_hash, model_key)` |
| `cache/<id>/remote-context.json` | `remote_contexts` table keyed `pr_id` |
| `touches/<agent>-<session>.json` | `touch_cache` table keyed `(agent, session_id, source_version)` |
| reviewer OpenCode session | `chat_threads` + `chat_messages` tables (role, file path, content, model, timestamps) |
| settings in OpenCode config | `settings` table (non-secret) + OS keychain (secrets) |

- **Legacy import (one-time, idempotent):** on first launch read `~/.local/share/meatfirewall/` (honouring `MEATFIREWALL_HOME`) and import PR records, verdicts, chunk progress, caches and context comments. Keep the old folder untouched as backup. Migration version in `schema_migrations`.
- **Portable home:** `MEATFIREWALL_HOME` still overrides the data directory (useful for tests). Hook scripts continue to write to the same home.
- **Concurrency:** all PR read-modify-write goes through the existing per-PR lock (single sidecar process makes this simpler than multiple OpenCode servers).

### 2.4 LLM layer and model routing

The current reviewer calls `ctx.generate.text` and lets OpenCode pick the provider. The standalone app needs its own provider layer:

- **Connection types (Settings → Models):**
  1. **Neon AI Gateway (recommended):** base URL + gateway token (or "Connect Neon" via Neon Auth/OAuth), OpenAI-compatible `/v1/chat/completions` and `/v1/models`. One credential reaches Claude and other hosted models. Models exposed by the branch are discovered at runtime from `/v1/models`.
  2. **Anthropic direct:** API key, models fetched from Anthropic API (fallback curated list for Claude models, including effort/thinking variants).
  3. **OpenAI-compatible:** base URL + API key + optional manual model IDs (covers local Ollama/LM Studio and other gateways).
- **Model reference:** `{ connectionId, modelId, effort?: string }`. Persisted on the reviewer config and on each PR (`reviewModel`) so switching models is explicit per PR as today.
- **Capabilities:** the catalogue records context window, streaming support, reasoning-effort options and naming; the pre-review and chat use the same client. JSON mode for briefs is implemented with prompt + robust extraction (as today) and optional `response_format` when supported.
- **Streaming:** SSE deltas forwarded over JSON-RPC notifications → Tauri events → React. Abort via `AbortController` for **■ stop**. Messages sent while a response runs queue exactly like today.
- **Reviewer agent replacement:** `reviewer.ts` becomes an in-process conversation: system prompt unchanged; seeded context entries (`pr-context`, `authoring-history`, `focused-file-history`, `focused-diff`) rebuilt on focus and included/refreshed per turn; chat threads stored per file. No shell/edit tools exist, so the read-only guarantee is structural.
- **Secrets:** API keys and gateway tokens are write-only from the UI, stored in the OS keychain through Rust (`keyring` crate). The sidecar receives them via env/stdin handshake, never in SQLite or logs.

### 2.5 Neon backend

Neon is used in two layers, with the app fully functional without the cloud layer if the user brings direct provider keys.

**Always useful — Neon AI Gateway:** the default model connection. The implementation uses the Neon AI Gateway skill; gateway URL/token come from the user's Neon project (`neon.ts` with `aiGateway: true`, or manual paste in Settings). This also gives the implementation agent a single credential to test Claude models.

**Optional cloud sync & large-context storage (v1.1, behind a Settings toggle):**

- **Neon Postgres schema (in `packages/neon/migrations`):**
  - `users` (managed by Neon Auth / Better Auth with GitHub OAuth so identity matches GitHub),
  - `workspaces` (personal default),
  - `prs` (id, owner, repo, number, url, review_model, updated_at),
  - `pr_records` (JSON snapshot of local record minus caches),
  - `briefs` (pr_id, path, diff_hash, model_key, payload),
  - `verdicts`, `chat_threads`, `chat_messages`,
  - `context_snapshots` (pr_id, version, created_at, compressed JSON, char_count).
- **Neon Functions (Hono API):** `/v1/me`, `/v1/prs` (list/upsert/delete), `/v1/prs/:id/bundle` (pull full state), `/v1/contexts` (upload/fetch context snapshot), `/v1/contexts/resolve/:token` (public read for a published context token). Auth enforced in the Function with Neon Auth JWTs; no RLS-only security.
- **Why:** (a) sync reviews across machines, (b) store the *untrimmed* review context so the GitHub comment can carry a short token + link alongside the inline payload, solving the 64k trim limit while keeping the PR comment self-contained when offline, (c) share briefs across a team without publishing prompts in a public comment if they choose token-only mode.
- **Privacy default:** sharing to Neon is **off** until the user opts in per PR; the self-review publish dialog shows exactly what leaves the machine (prompts, code snippets, briefs, Q&A) and whether it goes inline to GitHub, to Neon with a link in the PR, or both.
- **AI Gateway credential:** stored in the keychain; the app never embeds a project API key in the binary.

---

## 3. Parity matrix

Every capability in the current plugin/README must land in the standalone app.

| # | Capability (current behaviour) | Standalone implementation | Phase |
|---|---|---|---|
| 1 | Capture PR from Claude Code `PostToolUse` on `gh pr create` + `SessionStart` index | Same hook logic; writes inbox JSON; installer in Settings → Agents | P4 |
| 2 | Capture PR from OpenCode bash tool `gh pr create` | Thin OpenCode plugin shim (or hook) that forwards to inbox; installer copies/links it | P4 |
| 3 | Capture PR from Antigravity plugin hooks | Existing plugin generator/installer; status check in Settings | P4 |
| 4 | Multi-session association: PR + other recent sessions in same project; 14-day discovery; evidence labels | Reuse `discover.ts`; tests with fixtures | P1 |
| 5 | Transcript parsing: Claude JSONL + subagents, OpenCode messages, Antigravity JSONL + summaries DB + subagent attribution; error tool results dropped | Reuse `transcripts.ts`, `touches.ts`, `antigravity.ts` | P1 |
| 6 | File→session touch extraction incl. shell edits, renames, path roots, cache | Reuse; cache moves to SQLite table | P1 |
| 7 | GitHub: list PRs, details, files, patches, diffs, viewer login, create/update comments, reviews, minimize comment; 60s cache; Refresh/Add PR by URL/Remove | Reuse `github.ts`; add timeouts + structured errors surfaced as toasts | P1 |
| 8 | Three-pane review: file list with ± and ◆N, diff with line numbers, touched-by strip, chat | New React UI, OpenCode-like visual language | P2 |
| 9 | Moved-without-changes collapsed group; rename display (old→new); pure-move reviewer hint | Port logic + UI | P2 |
| 10 | Large files >1,000 changed lines: chunks collapsed first, expand on review, paired replace slices, progress saved, history filtered to chunk edits | Reuse `chunks.ts`; diff renderer supports chunk headers/progress | P1/P2 |
| 11 | First-open reviewer model choice (filterable list + effort variants) | Onboarding step, backed by Settings → Models | P3 |
| 12 | Pre-review briefs: runs only when PR opened; per-file JSON brief (severity, what, why, intent, concerns, step notes); 3 concurrent calls; skip low-touch; reuse by diff hash; re-brief with current model; lock | Reuse `prereview.ts` with new LLM client | P3 |
| 13 | File order: least severe first, low-touch collapsed at bottom; ranked pointer; ✓ reviewed | UI selector over briefs | P2 |
| 14 | Autopilot: 30s + 0.15s/line over 60 (cap 5m); chunks ≥20s/chunk (cap 15m); timers split across steps; scroll/highlight; prev/play-pause/restart/skip; never enters low-touch (wraps); persists position/reviewed; waits for brief | Reuse timer math; React state + SQLite | P2 |
| 15 | Right pane: brief, walkthrough steps follow autopilot, click-to-jump; chat scoped per file; message pauses autopilot; context refresh on focus | React UI + reviewer loop | P2/P3 |
| 16 | OpenCode-style composer: multi-line, send/stop, queue while running, model control | React `<textarea>` + toolbar; model picker opens same list as settings | P2/P3 |
| 17 | Verdicts per file (✓ Approve / ✎ Changes) at bottom-left; change request uses composer note or prompts for one; moves to next undecided; Submit review card lists what will publish; nothing sent until Publish | React + SQLite + existing plan builder | P2 |
| 18 | Self-review: detect PR author == viewer; approving publishes context comment (readable summary + gzip/base64 payload under 64k with shrink/trim), updates existing comment, then minimizes as resolved; change requests become a COMMENT review | Reuse `context.ts` + `github.ts`; add token/Neon mode | P5 |
| 19 | Third-party review: import author's context comment into local cache, reuse briefs when diff hash matches, show "Using @author's review context", use remote digest in pre-review/chat, approve publishes normal review | Reuse `context.ts`; UI source badge; tests | P5 |
| 20 | Context comment round-trips at 30 → 6,000 files; never mid-JSON truncation | Existing fix retained + regression tests | P5 |
| 21 | PR notifies when captured; appears in list live | Sidecar event → Tauri notification + UI update | P4 |
| 22 | Settings page for hooks/status | Expanded into full Settings app (§5) | P3/P4 |

---

## 4. Screens and UX

### 4.1 Window model

- **Main window (Review):** left file list + PR controls + verdict buttons; middle diff + autopilot bar; right brief + per-file chat + composer. Resizable panes with sensible min widths; narrow mode stacks/overlays if window is small. This is a normal resizable window — full screen works natively.
- **Settings window:** separate window opened from the app menu (`⌘,`), titlebar gear, or onboarding. Non-modal so you can compare with a review.
- **Tray / menu bar item:** Open Review, Open Settings, status (capture listener), Quit. Closing the last window keeps app in tray if capture listener is enabled; otherwise quits.
- **Keyboard:** `⌘⇧M` opens/focuses Review; `⌘,` Settings; `⌘N` Add PR; Enter sends in composer, Shift+Enter newline (real textarea semantics).
- **Visual language:** keep the existing OpenCode-inspired look (surface/border tokens, rounded 14px composer, monospace diff, compact sidebar). Define tokens in CSS variables and a small component library (`Button`, `Field`, `Select`, `Toast`, `IconButton`, `Tooltip`). Dark and light themes follow system.

### 4.2 Review window (replaces `gui/views.ts`)

- **Left panel:** PR picker, Add PR (inline URL input + Add/Cancel), Refresh, Remove, totals; file list sections (`Needs review` ordered by severity ascending, `Moved without changes`, `Low-touch` collapsed); per-row path/rename/± counts/◆N/severity/✓/chunk progress `3/8`/current pointer; `Pre-review / Re-brief` button with progress (`12/27`); bottom sticky verdict buttons + Submit review.
- **Middle panel:** header with path, rename origin, ± counts, touched-by strip + Ask why; virtualized diff (unified, line numbers, hunk separators, word-level highlight optional); chunk view for large files (collapsed headers, expand current/reviewed, Reviewed → next / Prev); autopilot bar (⏮ ▶/❚❚ ↻ ⏭, countdown ring/bar, step name, "Paused for chat" state); submit review card as an inline overlay listing approvals/change notes and Publish button (with explicit confirmation for self-review context content).
- **Right panel:** focused file brief header (severity chip, intent chip, "Using @author's review context" badge); what/why/concerns/steps with active-step highlight; below, per-file chat thread with message tags; composer at bottom (multi-line auto-grow textarea, model button showing current model, send/stop; requesting-changes banner with cancel; summary placeholder during submit).
- **First run / no model:** a dedicated onboarding screen before any briefing: pick connection (if none) → pick reviewer model (searchable list, effort dropdown) → optionally install agent hooks → Done.

### 4.3 Error and empty states

- `gh` missing or unauthenticated: actionable card with copyable `gh auth login` instructions and Recheck.
- Network failure fetching a PR: keep cached data, show stale badge + retry.
- Reviewer/provider error: inline system message in chat + toast; never leave spinner stuck.
- No PRs: empty state with Add PR and hook setup link (no demo data).

---

## 5. Settings page (detailed)

Accessible from the app menu (`⌘,`), titlebar gear, and first-run onboarding. A left navigation list with sections: **Models**, **Review**, **Agents**, **GitHub & Account**, **Data & Privacy**, **General**. Each section is a route in the Settings window so it can also be deep-linked (`meatfirewall://settings/models`).

### 5.1 Models

The core of the new page. Purpose: set up model access once, then choose the reviewer model (and optional per-PR overrides) without editing config files.

**A. Model connections**

A list of configured provider connections. Each row shows name, type, base URL, status (last test result/time), and actions (Set default, Test, Edit, Delete). **Add connection** opens a form with a type picker:

| Connection type | Fields | Notes |
|---|---|---|
| **Neon AI Gateway** (recommended) | Display name; Gateway base URL (prefilled from Neon project when using "Connect Neon"); Gateway token (password field, stored in keychain); Model filter (optional); **Connect with Neon** button (Neon Auth OAuth flow in system browser → callback deep link) | Discovers models from `GET {baseUrl}/v1/models`. Token never leaves keychain; UI shows `••••1234` only. |
| **Anthropic** | Display name; API key (password, keychain); Base URL (default `https://api.anthropic.com`, editable for proxies); optional model list override | Key validated with a cheap models request / minimal message. Shows curated Claude list if API discovery unavailable. |
| **OpenAI-compatible** | Display name; Base URL (required); API key (optional for local endpoints); model IDs (comma-separated or fetched from `/models`); context window override (optional); supports streaming toggle; supports reasoning-effort toggle | Covers Ollama, LM Studio, OpenRouter, vLLM, etc. |

Form actions: **Test connection** (runs a minimal request against a selected/first model, shows latency + resolved model name + specific error), **Save** (disabled until required fields valid), **Cancel**. Saving triggers model catalogue refresh and invalidates cached token/prio data (not briefs).

**B. Model catalogue**

- Refreshed from each enabled connection on open / Refresh button; cached with timestamp in SQLite.
- Columns/fields: model name, id, provider, context window (if known), capabilities badges (streaming, reasoning effort, JSON), connection.
- Search/filter box (real `<input>`) and "show only connected/reachable" toggle.
- Manual "Add custom model" fallback for providers that don't expose a list.

**C. Reviewer defaults**

- **Reviewer model** picker: searchable list grouped by connection, showing effort/variant submenu where the model supports it (same picker component used in onboarding and composer). Default: none until the user chooses (preserves current first-open gate).
- **Effort / reasoning level:** default variant for models that support it (e.g. low/medium/high); stored in the model reference.
- **Pre-review:** number of parallel brief calls (default 3, 1–8), toggle "Run pre-review automatically when a PR is opened" (default on; capturing a PR still never spends tokens), context budget note (auto-compaction at ~80k chars digest cap), "Re-brief all files" action per PR stays in the review window.
- **Chat:** allow switching model per message (default on), queue messages while streaming (default on).
- **Cost/safety:** warn before sending if estimated input tokens exceed threshold (configurable, default off), max output tokens per brief (default 4k) and chat (default 8k).

**D. Per-PR model state (read-only list)**

Shows PRs with a stored `reviewModel` different from the current default, with a "Use default" action. Matches current behaviour where choosing a model applies to the active review session.

**Validation and behaviour**

- All fields use normal React controlled inputs; secrets never round-trip back to the UI after save.
- "Test connection" and saving errors show inline under the relevant field (`401 invalid key`, `model not found`, `timeout after 15s`).
- Deleting a connection used by a PR's stored model keeps the PR readable; the next send prompts to choose another model.
- Changing the reviewer model affects the *next* message and re-briefs only when the user runs Pre-review/Re-brief (same diff-hash reuse rules, model key includes model+effort).

### 5.2 Review

- Autopilot timing overrides (defaults preserving current formula: base 30s, +0.15s/line over 60, cap 5m; chunk min 20s, cap 15m; optional "pause during chat" default on).
- Low-touch rules viewer (list of glob patterns / generated / lockfile / binary / pure-move) with ability to add patterns and toggle low-touch handling (read-only display in v1 if editing risks parity; add "custom low-touch patterns" as an optional field).
- Severity order (least severe first) fixed, with toggle to show severe first (default off).
- Discord/notifications: toast vs system notification when a PR is captured, when pre-review finishes.

### 5.3 Agents

Cards for each capture source with live status and one-click install/uninstall:

- **Claude Code:** detects `~/.claude/settings.json`, shows whether MeatFirewall handlers are present/up to date, path to installed hook, Install / Uninstall / Reinstall buttons (runs the bundled hook installer; no repo dependency), last event received timestamp. Explains it hooks `SessionStart` and `PostToolUse` (Bash, `gh pr create`). Requires restarting active Claude Code sessions.
- **OpenCode:** status of the capture shim in `~/.config/opencode/opencode.json` (and project-level opt-in), install/remove buttons; explains no longer required for the UI.
- **Antigravity:** detection of `agy` CLI, plugin validation/install/uninstall buttons, last event timestamp.
- **Test capture button:** simulates a `gh pr create` event into the inbox and shows it appearing in the PR list (uses a fake demo PR only in this explicit test path).
- Hook health: inbox path, last drained event, errors from hook scripts.

### 5.4 GitHub & Account

- `gh` CLI status (installed version, authenticated login, scopes) with Recheck and copyable setup instructions.
- Detected viewer login (`gh api user`) and author-matching note (self-review vs third-party).
- Optional **MeatFirewall account (Neon Auth):** Sign in with GitHub (opens system browser, deep-link callback), signed-in email/login, workspace name, Sign out. Shows whether cloud sync is enabled. Signing in is optional; without it everything works locally except sync/full-context links.
- **Cloud sync** toggle (requires sign-in): sync PR records/briefs/verdicts/chat across devices; per-PR opt-in for uploading untrimmed context snapshots. Explains what is uploaded.
- GitHub write confirmation: always require pressing Publish in the review card; setting to "remember last choice for context visibility" only controls default radio selection.

### 5.5 Data & Privacy

- Data folder path with **Reveal in Finder**, database size, cache sizes (diff cache, touch cache, briefs, contexts), **Clear caches**, **Clear imported legacy data copy**.
- Context sharing explanation: publishing a self-review posts prompts, code snippets, briefs, verdicts and Q&A to the PR (anyone who can see the PR) and optionally to Neon. Shows size trimming behaviour and local history retention.
- Export/Import (JSON bundle of PRs, briefs, contexts) for backup.
- "What is stored where" table (local SQLite, OS keychain, GitHub, Neon).

### 5.6 General

- Appearance (system/light/dark), launch at login, keep running in menu bar for capture, check for updates (Tauri updater), app version, open logs folder, reset onboarding (re-run model setup).
- Diagnostics: copy sanitized log bundle (no secrets/prompts) for bug reports.

### 5.7 Settings data model

SQLite `settings` (JSON values) + `connections` table:

```ts
type ModelRef = { connectionId: string; modelId: string; effort?: string }

type Connection = {
  id: string
  name: string
  kind: "neon-gateway" | "anthropic" | "openai-compatible"
  baseUrl: string
  // secret stored in OS keychain under key: mf.connection.<id>.key
  modelFilter?: string
  manualModels?: { id: string; label?: string; contextWindow?: number; efforts?: string[] }[]
  capabilities?: { streaming?: boolean; effort?: boolean; json?: boolean }
  lastTest?: { at: number; ok: boolean; message?: string; latencyMs?: number }
  createdAt: number
}

type Settings = {
  schemaVersion: 1
  defaultConnectionId?: string
  reviewerModel?: ModelRef             // none until chosen (onboarding gate)
  prereview: { auto: true; concurrency: 3; maxBriefTokens: 4000 }
  chat: { allowPerMessageModelSwitch: true; queueWhileStreaming: true; maxTokens: 8000 }
  autopilot: { baseSeconds: 30; perLineSeconds: 0.15; lineThreshold: 60; maxMinutes: 5; chunkMinSeconds: 20; chunkMaxMinutes: 15; pauseOnChat: true }
  agents: { claude: boolean; opencode: boolean; antigravity: boolean }
  sync: { enabled: false; workspaceId?: string; shareContextToNeon: false }
  appearance: "system" | "light" | "dark"
  updates: { autoCheck: true }
}
```

Secrets are referenced in settings only by keychain key; the keychain is accessed through Rust commands `secret_get/set/delete` and never persisted in SQLite or logged.

---

## 6. Core module refactor map

| Current file | Action | Notes |
|---|---|---|
| `src/index.ts` | Split | PR capture/hooks → `capture/`; RPC impls → `server.ts`; pre-review kick → `prereview.ts`/`server.ts` |
| `src/rpc.ts` | Replace | Zod-validated JSON-RPC for sidecar: `listPRs`, `getPR`, `getFileDiff`, `getFileSessions`, `focusFile`, `focusChunk`, `getChat`, `sendChat`, `stopChat`, `addPR`, `removePR`, `refreshPR`, `getHistory`, `startPreReview`, `setVerdict`, `submitReview`, `publishContext`, `getSettings`, `updateSettings`, `testConnection`, `listModels`, `installAgent`, `...`; events `prsChanged`, `chatUpdated`, `chatDelta`, `prereviewUpdated`, `capture`, `toast` |
| `src/registry.ts` | Rewrite on SQLite | Keep legacy import; atomic transactions |
| `src/github.ts` | Reuse + harden | Timeouts, abort, typed errors, no stdout secret leaks |
| `src/transcripts.ts`, `touches.ts`, `discover.ts`, `filemap.ts`, `antigravity.ts`, `chunks.ts`, `detect.ts` | Move mostly unchanged | Pure logic; add unit tests/fixtures where missing; remove `Plugin.Context` dependencies |
| `src/context.ts` | Reuse | Keep v1 format compatibility; optional Neon token field in comment |
| `src/prereview.ts` | Adapt | Inject LLM client; otherwise same JSON schema/caching/locking |
| `src/reviewer.ts` | Rewrite | Own thread storage + prompt assembly + streaming + abort/queue; reuse `SYSTEM`, digest, chunk context, remote digest |
| `src/intake.ts` | Replace with inbox | File spool + optional compatibility HTTP listener |
| `src/types.ts` | Move to `packages/shared` | Add settings/connection types; keep wire names where useful |
| `gui/*` | Archive | Replaced by React app; keep as reference for copy/layout and icon paths |
| `scripts/*` | Move to `capture/installers` | Bundle as sidecar subcommands or bundled JS; self-contained, zero extra Node dependency |

Testing:

- Unit (Bun test + Vitest): transcript/touch fixtures, chunk reconstruction property tests, context round-trip sizes, brief normalization, autopilot schedule math, verdict/review plan building, settings validation.
- Playwright on the built Tauri app (or webview dev server for component tests): typing in every field, model picker, focus switching, autopilot controls/countdown, chunk review, verifying no keystrokes leak between fields; mock LLM via a local fixture server.
- Integration against a sandbox GitHub repo (never a real PR for write tests): comment create/update/minimize, review submit, import by a second simulated reviewer.
- CI matrix: macOS arm64 primary; typecheck/lint/unit on all.

---

## 7. Implementation phases and agent workflow

Each phase is one or more work packages. Implementers are Claude agents (Claude Code) with access to this repo and Neon skills where relevant. Every work package ends with: typecheck + tests green → **Sonnet 5.6 review of the diff** (correctness, parity against the matrix, security of secrets/network) → fixes → merge/commit. Phase gates add manual smoke checks where GUI behaviour is involved. A final **Opus 5.6 completeness review** audits the whole app against §3 and §5 and runs the release checklist.

### Phase 0 — Scaffold and guardrails (½ day)

- Tauri 2 app shell in `apps/desktop` (Rust + React/TS/Vite), dev HMR, packaged sidecar skeleton `packages/core` with stdin/stdout JSON-RPC ping and one event.
- Shared types package, lint/format, CI, test harnesses (Bun test, Vitest, Playwright, cargo test/clippy).
- Rust: window config, single instance, deep link scheme `meatfirewall://`, keychain commands, sidecar supervisor (restart on crash, log capture), update scaffold.
- First smoke: windows open, text fields take typing, sidecar echoes.
- Agent: Claude; review: Sonnet 5.6.

### Phase 1 — Core domain on SQLite (2–3 days)

- Move pure modules to `packages/core`, remove `@opencode/plugin` types/context.
- SQLite store + migrations + legacy importer from `~/.local/share/meatfirewall/`.
- GitHub wrapper hardening; file inbox capture replacing intake HTTP while keeping hook payload formats.
- JSON-RPC methods for PRs, files, diffs, sessions, context data; event bus.
- Tests: port/generate fixtures using the existing live PR record(s) read-only; importer idempotency; chunk + context round-trips.
- Agent: Claude; review: Sonnet 5.6.

### Phase 2 — Review UI (3–4 days)

- React app shell, tokens, components, routing between Review and Settings.
- Left/middle/right panes, diff virtualizer, chunk UI, touched-by strip, empty/error states, Add/Remove/Refresh PR, toasts/notifications.
- Autopilot controller (schedule math reused), focus/step sync, countdown bar, persistence; low-touch exclusion/wrap rules.
- Composer (multi-line textarea, Enter/Shift+Enter, queue/stop wired to core chat RPC), per-file threads.
- Verdicts + Submit review card (without GitHub publish yet — dry-run plan).
- Playwright coverage for all interactions including typing across fields.
- Agent: Claude; review: Sonnet 5.6; manual smoke by Rey for feel/layout.

### Phase 3 — Models, Settings and reviewer loop (3–4 days)

- LLM client connections (Neon AI Gateway, Anthropic, OpenAI-compatible), `/models` discovery, streaming chat, JSON brief calls, error mapping, timeouts, abort.
- Rust keychain integration + sidecar secret handshake.
- Full Settings window sections (Models first-class per §5, then Review, GitHub, Data & Privacy, General; Agents section lands with P4).
- Onboarding (connection → reviewer model → optional hooks), model picker component shared with composer.
- Rewrite reviewer loop + prereview on new client; model switching semantics; queueing.
- Tests with a local mock provider (OpenAI-compatible fixture) and at least one live Neon AI Gateway call using Claude (no writes to GitHub).
- Agent: Claude + Neon skill for gateway setup; review: Sonnet 5.6.

### Phase 4 — Capture integrations (1–2 days)

- Bundle hooks and installers (Claude Code, OpenCode shim, Antigravity) as sidecar subcommands; Settings → Agents UI with live status, install/uninstall/test capture.
- Notification on capture; file watcher for inbox; hook scripts self-contained and zero-dependency.
- Verify on this Mac: Claude hook capture into inbox; OpenCode shim; Antigravity structural test (`agy plugin validate`, no signed-in CLI assumed).
- Agent: Claude; review: Sonnet 5.6.

### Phase 5 — Context publishing and third-party import (2 days)

- Port self-review detection, publish dialog, context comment create/update/minimize; third-party import with brief reuse and source badge; compatibility with existing `meatfirewall-context` v1 comments.
- Tests: round-trip 30–6,000 files; sandbox repo publish/update/resolve; import by second profile.
- Agent: Claude; review: Sonnet 5.6.

### Phase 6 — Neon cloud layer (2–3 days, can overlap P3 diagnostics)

- `packages/neon`: `neon.ts` config (`aiGateway: true`, `functions`, `auth` as needed; confirm region availability), Postgres migrations, Hono Function API with auth middleware, tests against a Neon branch.
- App side: Cloud sync toggle, Neon Auth sign-in (system browser + deep link callback), push/pull sync with conflict policy (last-write-wins per record + updated_at, full bundle pull on new device), context snapshot upload and token link in PR comment, public resolve endpoint.
- Security review of auth, token scopes, what is stored; secrets never in git; use Neon branch-first workflow for schema changes.
- Agent: Claude with Neon skills (`neon`, `neon-postgres`, `neon-functions`, `neon-ai-gateway`, `neon-auth`); review: Sonnet 5.6 + security pass.

### Phase 7 — Packaging, migration, release (1–2 days)

- macOS signing/notarization (Developer ID), hardened runtime, sidecar binary signing, universal/arm64 build, DMG, updater manifest, auto-update.
- First-run migration test from a copy of the real data home (read-only copy); uninstall hook paths unaffected.
- README rewrite for standalone app + docs for hooks, settings, privacy, development.
- Agent: Claude; review: Sonnet 5.6.

### Phase 8 — Final verification (1 day)

- **Opus 5.6 completeness review** against §3 parity matrix and §5 settings page: walks every row, runs test suites, inspects diffs, flags gaps.
- Manual acceptance script on a clean macOS user account or fresh data home: install → onboarding → connect Neon AI Gateway → model pick → capture via Claude hook → pre-review → autopilot → chat typing → verdicts → self-approve publish (sandbox PR, never a real PR as a write test) → second reviewer import → approve.
- Release notes, version 1.0.0.

---

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Sidecar packaging/signing complexity (Bun binary inside Tauri bundle) | Prove in Phase 0 on a minimal binary; sign sidecar before app bundle; CI builds per target triple; fallback: keep core as bundled JS and run with bundled Bun runtime if compile/sign hits issues. |
| Parity regressions from moving code and changing storage | Port pure modules with existing tests/fixtures; import real legacy data and diff migrated state against source files; parity matrix checked per phase. |
| LLM provider differences (JSON briefs, effort variants, streaming formats) | Provider adapter boundary with capability flags; robust JSON extraction; mock provider in tests; manual check on Neon AI Gateway + Anthropic direct. |
| Secrets leakage (keys, tokens in logs/SQLite) | Keychain only; write-only UI; log redaction tests; sidecar receives secrets via handshake, never argv/env persisted. |
| Neon cloud scope creep / privacy | Cloud layer optional and off by default; local-first; explicit publish dialog listing what leaves the machine; GitHub comment remains self-contained. |
| Antigravity hook uncertainty | Installer can be validated structurally; capture test is best-effort until a signed-in `agy` session is available. |
| GitHub write tests touching real PRs | Use a sandbox repo + dedicated test account/token; never publish to real PRs automatically. |
| Window/WebView platform quirks | Standard Tauri patterns; Playwright + manual smoke on macOS full screen; no custom titlebar traps. |

## 9. Open decisions (defaults chosen, change before build if desired)

1. **Sidecar vs full Rust port:** default is Bun sidecar (fastest parity, single process from user's view). Revisit only if bundle size or signing becomes a problem.
2. **Neon AI Gateway as default provider:** default onboarding offers "Connect Neon" and direct Anthropic/OpenAI-compatible as alternatives. Requires a Neon project/account or manual gateway token.
3. **Cloud sync in v1:** default is to ship the local app first and include Neon sync/context tokens as Phase 6; it can be cut to v1.1 without blocking parity.
4. **Menu bar app behaviour:** default keep-running while capture hooks are installed; can be changed in General.

## 10. Definition of done

- [ ] Parity matrix (§3) all rows verified in Phase 8 audit.
- [ ] Settings page implements every section in §5, including Neon AI Gateway connection, Anthropic and OpenAI-compatible connections, model discovery/filter, reviewer model + effort, test connection, keychain-stored secrets.
- [ ] Typing works in every field; Playwright tests cover focus switching and composer input.
- [ ] Legacy data imports; existing context comments remain importable; new comments round-trip from 30 to 6,000 files.
- [ ] Hooks/installers work from the packaged app with no repo checkout.
- [ ] Sandbox GitHub tests pass for self-review publish and third-party approve.
- [ ] Neon Functions/Auth/Gateway integration tested on a non-production branch; no secrets committed.
- [ ] Signed macOS build, updater, README and privacy documentation complete.
- [ ] Sonnet 5.6 reviews recorded for every work package; Opus 5.6 final completeness report signed off.
