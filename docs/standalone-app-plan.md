# MeatFirewall Standalone: Implementation Plan

Status: ready for Phase 0
Owner: Rey
Implementation: Gemini Neon + Claude agents (§9)
Designs: [docs/design](design/), dark theme only
Previous version: [standalone-app-plan.v0.md](standalone-app-plan.v0.md)

"Neon" means two different things in this project. This document always writes **Gemini Neon** for the model that helps build the app, and **Neon Postgres / Neon Auth** for the database company's products.

---

## 1. What we are building

A macOS app that helps a human review pull requests written by coding agents. It captures the agent sessions behind a PR, works out which session made each edit, has a reviewer model brief every file against that history, and walks the human through the diff.

It replaces the OpenCode Desktop plugin, because text fields inside plugin windows could not be made to accept typing reliably.

**The core loop, which every phase protects:**

1. An agent runs `gh pr create`. The PR appears in MeatFirewall with its sessions attached. No tokens are spent.
2. The human opens the PR. Each file gets a brief: severity, why it changed, whether it matches the ask, concerns, steps.
3. Autopilot walks the files, least severe first. The human can stop and ask questions about any file.
4. Each file gets Approve or Changes. Nothing reaches GitHub until Publish.
5. On your own PR, approving publishes the review context as a comment, and the next reviewer's MeatFirewall imports it.

### Success criteria

1. Every row of the parity matrix (§6) passes its acceptance check.
2. Typing works in every field of the packaged app, including after switching files, panes and full screen.
3. A fresh install can go from first launch to a finished review without editing a config file.
4. Data in `~/.local/share/meatfirewall/` is imported without loss, and the old files are not modified.
5. Reviewing a PR needs no OpenCode process, unless that PR has OpenCode sessions to read.
6. The app is fully usable signed out and with cloud sync off.

### Not in v1

GitLab and local-branch review, realtime collaboration, team workspaces, Windows and Linux builds, light theme.

---

## 2. Decisions

| # | Decision | Source |
|---|---|---|
| D1 | Tauri 2 shell, React UI, Bun-compiled TypeScript core as a sidecar | Original plan |
| D2 | Multiple LLM hosts, from a catalogue of presets. No AI gateway of our own, and no preferred host | Rey |
| D3 | Neon is used for Neon Auth and Neon Postgres only | Rey |
| D4 | Accounts, sync and full-context links all ship in v1 | Rey |
| D5 | The API in front of Postgres is a Cloudflare Worker | Follows from D3; confirm in §11 |
| D6 | Walkthrough steps are written by the model and point at diff rows. Hunks are the fallback | Rey |
| D7 | Large files get one file brief up front, then a brief per chunk on demand with the next one prefetched | Rey |
| D8 | Undesigned screens are composed from `docs/design/styles.css` and reviewed as screenshots at each gate | Rey |
| D9 | One data home, `~/.local/share/meatfirewall/`, still overridable with `MEATFIREWALL_HOME` | §4.4 |

---

## 3. What the code check changed

These were checked against the repository, this Mac and vendor documentation on 2026-12-21.

| Original plan | What is true | Consequence |
|---|---|---|
| Transcript modules move "mostly unchanged" | OpenCode sessions are read through the plugin runtime (`ctx.session.*`) in `filemap.ts` and `discover.ts`. That runtime will not exist | Read them with `opencode session export <id>`. Tested through the existing parsers: identical file edits for all 4 sessions unchanged since the plugin cached them (one had 86 edits; the other three had none) |
| The reviewer has no tools, so it is read-only by construction | Today's reviewer can use read, grep and glob on the repo; only edit and shell are denied | Dropping them would be a regression. Add read-only repo tools (§4.7) |
| Playwright on the built Tauri app | Playwright cannot attach to Tauri's macOS webview, and `tauri-driver` has no macOS support | Playwright WebKit against the UI with a mock core, plus a native smoke suite using WebdriverIO's embedded Tauri provider (§8) |
| Sign-in returns through `meatfirewall://` | Neon Auth's OAuth server rejects custom schemes. It allows loopback redirects for desktop clients with PKCE | Sign in through a temporary loopback listener (§4.9) |
| 4k max tokens per brief | On current Claude models thinking counts towards `max_tokens`, so 4k can run out before any JSON appears | Default 16k, labelled as including reasoning, with truncation handled explicitly |
| Effort is low, medium or high | Levels differ by model; current Claude models have five | The effort control is built from each model's own levels |
| `gh` is simply available | Apps opened from Finder do not get the shell's PATH. With that PATH, `gh`, `node` and `opencode` were all missing here | Resolve tool paths explicitly (§4.3) |
| Move `src/` and `scripts/` | The live Claude and Antigravity hooks and the OpenCode plugin run from this checkout by absolute path | Copy, do not move. Remove the originals at cutover (Phase 7) |

**Defects in the current code to fix during the port, not carry over:**

- **Planted context.** `importRemoteContext` accepts a context comment from *any* commenter (`src/context.ts:283`), so a stranger could plant false history and briefs. Accept it only when the commenter is the PR author.
- **Stale verdicts.** Verdicts are not tied to a diff, so an approval survives new commits. Store the diff hash with each verdict (§5.4).
- **Unpinned reviews.** Reviews are submitted without a commit, so code pushed mid-review can be approved unseen. Submit against the reviewed head commit.

---

## 4. Architecture

```
MeatFirewall.app
  Rust shell       windows, menu, tray, updater, keychain, sign-in listener, sidecar supervisor
     │  Tauri commands and events
  React UI         review, settings, onboarding. No business logic
     │  JSON-RPC (newline-delimited, stdin/stdout, relayed by Rust)
  meatfirewall-core   Bun binary: SQLite, gh, transcripts, briefs, chat, LLM hosts, sync client
     │                    │                        │                         │
  ~/.local/share/     gh, git, opencode      LLM hosts (§4.5)      MeatFirewall Cloud (optional)
  meatfirewall/       (resolved paths)                             Worker → Neon Postgres
  inbox/ ← hooks                                                   Neon Auth
```

### 4.1 Sidecar

- Built with `bun build --compile` per target and bundled as a Tauri `externalBin`. A minimal version was built here: 59 MB, SQLite works, and it runs with the hardened runtime. Signing with real entitlements and notarization is still to be proven (spike S1).
- stdout carries protocol messages only. Logs go to stderr, and Rust writes them to a rotating file with secrets redacted.
- Rust restarts the core on a crash, at most 3 times a minute, then shows an error screen with **Restart** and **Open logs**.
- Every request has an id, a timeout and an error code. Long work returns at once and reports through events.

### 4.2 Repository layout

```
apps/desktop/src-tauri/    Rust shell
apps/desktop/src/          React UI: review/, settings/, onboarding/, components/, bridge/
apps/desktop/e2e/          WebKit UI tests and the native smoke suite
packages/shared/           Types, zod RPC contract, provider catalogue, error codes
packages/core/src/         github, transcripts, touches, discover, chunks, context,
                           prereview, reviewer, llm/, store/, capture/, repo/, sync/, server
cloud/                     Cloudflare Worker, migrations, sign-in and consent pages, neon.ts
fixtures/                  Synthetic transcripts, diffs, provider streams. Never real sessions
src/ gui/ scripts/         The current plugin. Untouched until cutover
```

Bun workspaces. TypeScript strict everywhere.

### 4.3 Finding external tools

The core looks for `gh`, `git`, `opencode` and `agy` in this order: the user's override in Settings, the PATH from one login-shell run at startup (3 s timeout), then `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.opencode/bin`. Settings shows the path and version found. Commands always run as argument arrays, never as shell strings.

### 4.4 Local storage

`app.db` (SQLite, WAL) goes in the existing home. The old `prs/`, `sessions/`, `cache/` and `touches/` folders are read once and never written.

```
~/.local/share/meatfirewall/
  app.db   inbox/   bin/mf-hook   logs/   (new)
  prs/ sessions/ cache/ touches/          (legacy, read-only)
```

| Table | Key | Holds |
|---|---|---|
| `prs` | `id` | Repo, number, URL, author, directory, head commit, review model, autopilot position, submitted review, context comment |
| `pr_sessions` | `pr_id, agent, session_id` | Transcript path, cwd, evidence, discovered flag |
| `session_index` | `agent, session_id` | SessionStart records |
| `gh_cache` | `pr_id, kind` | Details, files, diff, fetched time |
| `touch_cache` | `agent, session_id` | Signature, touches |
| `file_state` | `pr_id, path` | Reviewed flag, verdict, note, **diff hash**, chunk progress |
| `briefs` | `pr_id, path, chunk_key` | Brief JSON, diff hash, model, origin (`local` or `imported`). `chunk_key` is `''` for a file brief |
| `remote_contexts` | `pr_id` | Imported context, author, comment URL |
| `chat_messages` | `id` | PR, path, chunk, role, text, model, status, times |
| `connections`, `models` | `id` | LLM hosts and cached model lists |
| `settings` | `key` | JSON values |
| `sync_queue` | `id` | Pending cloud writes |

**Import rules.** Runs once and is safe to repeat. It counts records in and out and reports any mismatch. The old reviewer chat lives in an OpenCode session, so it is fetched with `opencode session export` where possible and skipped with a notice otherwise. A saved model whose host is not configured becomes "choose a model". Existing briefs keep their diff hash, so they are not paid for again.

### 4.5 LLM hosts

Keep the provider catalogue as pure TypeScript in `packages/shared`.

**Presets**

| Group | Hosts |
|---|---|
| Frontier | Claude, OpenAI, Google Gemini, Azure OpenAI |
| Zero data retention | Fireworks, Cerebras, DeepInfra, Groq, Together AI, OpenRouter |
| Europe | Mistral |
| Chinese model makers | Z.ai, Qwen, DeepSeek, Moonshot |
| Subscription plans | Qwen Token Plan, Z.ai Coding Plan. Token Plan is shown here because the current reviewer (`alibaba-token-plan/glm-5.4`) runs on it. Check each plan's terms allow this use |
| Your own | Ollama, LM Studio, Other endpoint |

A person can connect several hosts, and the same host twice with different keys. No host is preselected or marked recommended.

**Two wire adapters behind one interface**

```ts
interface LlmClient {
  listModels(signal: AbortSignal): Promise<ModelInfo[]>
  stream(req: LlmRequest, signal: AbortSignal): AsyncIterable<LlmEvent>
  test(modelId: string): Promise<{ ok: boolean; latencyMs: number; error?: LlmError }>
}
type LlmEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning" }                    // progress only, never shown or stored
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "done"; stop: "end" | "max_tokens" | "tool_use" | "refusal"; usage: Usage }
```

- **Anthropic Messages** for Claude: `output_config.effort`, prompt caching on the stable prefix, and model limits and capabilities from the Models API.
- **OpenAI-compatible chat completions** for everything else, with each host's reasoning and privacy settings taken from the catalogue.

**Rules**

- Effort levels come from the model. If a host rejects an optional setting, retry once without it and remember that for the connection.
- Do not hardcode which Claude models can turn thinking off: Opus 5.6 and Sonnet 5.6 reject that setting with a 400. Use the Models API's capabilities instead.
- A `max_tokens` stop is reported as truncation. A brief retries once with double the limit, within the model's maximum.
- 429 and 5xx back off, honour `Retry-After`, and lower concurrency for that connection. Subscription plans start at 2 parallel calls, others at 3.
- Unknown context size or capability is shown as unknown, not guessed.
- Keys live in the macOS Keychain. The UI sends a key to Rust and can never read it back. Rust passes it to the core over stdin. Keys never appear in SQLite, arguments, environment, logs or sync.
- A key is sent only to its connection's own address. Changing the address requires entering the key again. Plain `http` is allowed only for private addresses.

### 4.6 Capture

Hooks run on every shell command an agent makes, so they must be tiny and must not depend on Node, this checkout, or the app running.

- `bin/mf-hook` is a short POSIX shell script. It saves the event to `inbox/` (temp file, then rename) only for a session start or when the payload mentions `gh pr create`. It also records the cwd, branch and head commit, because the PR may be looked up later. It always exits 0, and prints `{}` for Antigravity.
- The core drains the inbox at startup and while running. The strict `gh pr create` check stays in TypeScript, so there is one copy of that logic.
- `inbox/` is readable only by the user. Files are deleted once processed. Failures move to `inbox/failed/` and appear in Settings → Agents.
- The OpenCode shim is one dependency-free plugin file that writes the same event. It has no UI and no server.
- Installers detect the old checkout-based hooks and replace them. They back up the file, change only MeatFirewall's entries, and never touch other hooks.

### 4.7 Reviewer

An in-process conversation that replaces the OpenCode session.

- **Prompt order**, stable parts first so caching works: system prompt, PR context, authoring history, then brief, focused diff, file history, conversation.
- **Threads are per file.** The model also gets a short digest of questions asked on other files (up to 6k characters), because today's single session remembers them.
- **Repo tools:** `read_file`, `grep` and `list_files`. They read git objects at the PR's head commit (`git show`, `git grep`, `git ls-tree`), never the working folder. That gives the right version and keeps untracked files such as `.env` out of reach. If the commit is not local, `read_file` uses the GitHub API and `grep` is unavailable. Limits: 12 calls a turn, 60k characters a result.
- Models without tool support still work, without repo access.
- **Stop** aborts the request and keeps the partial answer. Messages sent while one is running are queued.

### 4.8 Untrusted content

Diffs, PR descriptions, transcripts and imported context may be hostile. All of it is passed to the model as delimited data. Markdown is sanitised, remote images are blocked, links open in the default browser after an `https` check, and the webview has a strict CSP. Imported payloads are capped at 5 MB after decompression and validated before use.

### 4.9 MeatFirewall Cloud

Optional, and off until the person signs in and turns it on. Hono on a Cloudflare Worker, Neon Postgres through Hyperdrive with query caching off, migrations in the repo, tests on PGlite.

**Sign-in**

1. The app starts a listener on `127.0.0.1` and opens the browser. Neon Auth is the OAuth server; the app is a public client using PKCE and `state`.
2. The Worker hosts the sign-in and consent pages. The person signs in with GitHub, using our own GitHub OAuth app.
3. The browser returns to the loopback address. The app exchanges the code, stores tokens in the Keychain and closes the listener. Timeout: 5 minutes.

Redirect addresses must match exactly, so register three fixed ports and use the first free one. Avoid 47823, which the current plugin uses. Neon's OAuth server is in beta, so spike S5 proves this flow, including token refresh, before anything depends on it.

GitHub sign-in is identity only. All GitHub reads and writes still go through `gh`.

**Tables.** Every table has `user_id`, and every query filters on the verified token's subject.

| Table | Holds |
|---|---|
| `prs`, `file_states`, `briefs`, `chat_messages` | Synced copies of the local records |
| `context_snapshots` | Full review context, compressed, 5 MB maximum |
| `context_links` | SHA-256 of the link token, snapshot, created, revoked |

**API**

| Route | Purpose |
|---|---|
| `GET /v1/me`, `DELETE /v1/me` | Account; delete the account and all its data |
| `POST /v1/sync/push`, `GET /v1/sync/pull?cursor=` | Batched changes, resumable |
| `POST /v1/contexts`, `DELETE /v1/contexts/:id` | Publish and revoke a full context |
| `GET /v1/contexts/resolve` | Fetch by link token, sent in a header |

- **Conflicts:** newest write wins per file verdict and per brief. Chat is append-only. Autopilot position is not synced.
- **Never synced:** keys, transcripts, raw diffs, local paths.
- **Links** use a 256-bit random token stored only as a hash. Anyone holding the link can read that context, which matches who can already read the PR comment it sits in. The dialog says so.
- **Privacy statement:** data is encrypted in transit and at rest, but the service can technically read it. It is not end-to-end encrypted.

---

## 5. Behaviour the designs require

### 5.1 Briefs and steps

```ts
type Brief = {
  v: 2
  severity: 1 | 2 | 3 | 4 | 5
  title: string; what: string; why: string
  intent: "matches" | "partial" | "diverges" | "unexplained"
  concerns: string[]
  steps: { title: string; note: string; rows: [from: number, to: number][] }[]
  chunkTitles?: string[]      // file briefs of large files
  sessions: string[]
}
```

- The prompt numbers each diff row, and steps refer to those numbers. The model writes 1 to 6 steps.
- Code validates them: drop ranges outside the diff, order steps by first row, and add a final "Remaining changes" step for any hunk no step covers. **Autopilot therefore always shows every change.**
- If no valid step remains, use one step per hunk. Old and imported briefs, whose steps are hunk numbers, load the same way.
- Moving to a step scrolls to its first row and marks all its rows.

### 5.2 Autopilot

Timing is unchanged: 30 s, plus 0.15 s per changed line over 60, up to 5 minutes. Large files get at least 20 s per chunk, up to 15 minutes. Time is shared across steps by changed rows. It pauses on chat, change requests, submit and the model picker, waits for a pending brief, never enters low-touch files, and wraps to the top.

### 5.3 Large files

- The threshold stays **more than 1,000** changed lines.
- Opening the PR creates the file brief, which sets severity and names the chunks.
- Focusing a chunk requests its brief and prefetches the next one only. Results are saved by chunk content, so new commits only re-brief chunks that changed.
- Reviewed chunks collapse, as designed. Today they stay open.
- Chat in a large file is scoped to the current chunk and labelled with it.

### 5.4 Verdicts and new commits

- A verdict stores the file's diff hash. If the diff changes, the file shows "Changed since your verdict" and needs a new one.
- Submit re-checks the head commit first. If it moved, the app refreshes and shows what changed instead of publishing.
- Submit is available once every file outside low-touch has a verdict, as today.

### 5.5 Publishing your own review

The dialog follows design 05, plus:

- **Preview** opens the exact comment text.
- A **secret scan** covers everything to be published. Matches are listed and redacted by default.
- If content was trimmed to fit GitHub's limit, it says what was dropped.
- The Neon option is a **checkbox**, not a second radio button, since it says "also". Label: "Also store full context in MeatFirewall Cloud". Signed out, it offers sign-in.
- The comment keeps the v1 format so existing comments still import. New-style steps go in an added field that old readers ignore.

If publishing succeeds but a later part fails (minimizing the comment, uploading), the dialog says which part failed and offers to retry only that part.

---

## 6. Parity matrix

| # | Capability | Acceptance check | WP |
|---|---|---|---|
| 1 | Claude Code capture | `gh pr create` in a new session shows the PR with that session, with the app open or closed | 4A |
| 2 | OpenCode capture | Same, through the shim | 4A |
| 3 | Antigravity capture | Same through `agy`; PR resolved without command output | 4A |
| 4 | Session discovery (14 days, evidence labels) | Fixture repo finds the same sessions as the plugin | 1C |
| 5 | Transcript parsing, three agents, subagents, failed edits dropped | Output identical to the current modules on fixtures | 1C |
| 6 | File-to-session links, shell edits, renames, worktrees | As above | 1C |
| 7 | GitHub list, add, refresh, remove, 60 s cache | Works; offline shows cached data marked stale | 1B |
| 8 | Three-pane review, ± counts, ◆N, touched-by, Ask why | Matches design 01 | 2A, 2B |
| 9 | Moved files grouped, old → new shown | Pure moves never reach the model for a brief | 2A |
| 10 | Large-file chunks, paired replacements, saved progress | Chunks applied in order rebuild the file (property test) | 1C, 2B |
| 11 | Model choice required before any briefing | No LLM request before a choice is made | 3A |
| 12 | Briefs: on open only, reuse, low-touch skip, Re-brief | Reopening an unchanged PR makes zero calls | 1E |
| 13 | Order by severity, low-touch last, ✓ and pointer | Same order as `reviewOrder` | 2A |
| 14 | Autopilot | Timing tests with a fake clock; position survives restart | 2C |
| 15 | Brief pane, step sync, click to jump, per-file chat | Matches design 01 | 2C, 2D |
| 16 | Composer: multi-line, send, stop, queue, model control | Full typing suite passes | 2D |
| 17 | Verdicts, change notes, submit preview | Nothing is sent before Publish | 2E |
| 18 | Self-review context comment, update, resolve | Sandbox PR: create, then update the same comment | 5A |
| 19 | Import the author's context | Matching briefs reused; comments from non-authors ignored | 5A |
| 20 | Context round trip, 30 to 6,000 files | Always valid, always under the limit | 5A |
| 21 | Capture notification, live list | Appears without a refresh | 4A |
| 22 | Settings | Every section in §7.2 works | 3A, 3B |
| 23 | Reviewer reads the repo | Reads at the head commit; cannot reach untracked files or write | 1E |

---

## 7. Screens

### 7.1 Designed

| File | Screen |
|---|---|
| `01-review` | Main review |
| `02-review-large-file` | Chunked review |
| `03-settings-models` | Settings → Models |
| `04-onboarding-model` | Onboarding, step 2 |
| `05-self-review-publish` | Publish your own review |
| `06-third-party-review` | Reviewing with imported context |

`styles.css` is the source for tokens and components. Port it into the UI rather than redrawing it.

**Where to depart from the mockups**

| Mockup | Build |
|---|---|
| Titlebar status sits above the gear and is cut off | One row. `.titlebar .right` also picks up the right pane's `.right` rule; rename one |
| Neon AI Gateway connection, "Recommended" badges, "Loaded from Neon AI Gateway" | Hosts from §4.5, no recommended host |
| Model names, context sizes, Low/Medium/High | Placeholder data. Use live values and each model's own levels |
| 02 shows a 796-line file as large | Threshold is over 1,000 |
| 06 says "9 files · 14 need review" | Sample error. Counts always come from data |
| ◆0 is grey on one row, amber on others | Always amber |
| Brief shows why, concerns and steps only | Add the brief's title as the lead line, and "What changed" as a collapsed section |
| Severity 3 reads "Moderate"; the code says "medium" | Use "Moderate" in the app. Published comments keep the existing words |

### 7.2 To compose from existing styles

| Screen | Contents | WP |
|---|---|---|
| Onboarding 1 | Pick a host, enter a key, test | 3A |
| Onboarding 3 | Install agent hooks; can be skipped | 4A |
| Settings → Models: add and edit connection | Host picker by group, form, test result under the relevant field | 3A |
| Settings → Review | Autopilot timing, extra low-touch patterns, notifications | 3B |
| Settings → Agents | Per agent: status, install, remove, last event, errors, test capture | 4A |
| Settings → GitHub & Account | `gh` status and login, sign in, sync toggle | 3B, 6B |
| Settings → Data & Privacy | Data folder, sizes, clear caches, export and import, what is stored where, delete cloud data | 3B, 6B |
| Settings → General | Launch at login, menu bar, updates, tool paths, logs, reset onboarding | 3B |
| Request changes | Composer with a banner and Cancel | 2E |
| Submit, normal review | Approve or request changes, with the notes listed | 2E |
| Model picker popover | Same list as onboarding, opened from the composer | 3A |
| PR picker, Add PR | List with title, repo, sessions; inline URL field | 2A |
| Moved file | Old path → new path in place of a diff | 2B |
| Empty and error states | No PRs, `gh` missing or signed out, offline, brief failed, chat failed, core stopped | 2A to 2E |

Keyboard: `⌘⇧M` review window, `⌘,` settings, `⌘N` add PR, `⌘F` filter. Enter sends, Shift+Enter adds a line, and Enter while composing with an input method never sends. Every control is reachable by keyboard and has a visible focus ring.

---

## 8. Testing

| Layer | Tool | Covers |
|---|---|---|
| Core | `bun test` | Parsers, chunks, briefs, timing, storage, import, context comments |
| Old vs new | `bun test` | The same fixtures through `src/` and `packages/core`, outputs compared |
| LLM adapters | Local fixture server | Streams split at awkward points, errors, truncation, abort, tool calls |
| UI | Playwright WebKit with a mock core | Every screen and state, typing suite, screenshots compared with the designs |
| Native | WebdriverIO embedded Tauri provider | Packaged app: launch, typing, core running, relaunch |
| Rust | `cargo test`, `clippy` | Supervisor, keychain, sign-in listener |
| Cloud | Vitest with PGlite | API, one user cannot read another's data, link revocation |
| GitHub writes | Sandbox repo only | Publish, update, resolve, approve |

**Typing suite**, run on every field: type, paste, undo, select all, switch file while typing, type while a response streams, type during autopilot, input-method composition, full screen.

**Safety rules for agents:** never write to any real PR. Never commit real transcripts or keys. Tests always set `MEATFIREWALL_HOME` to a temp folder.

---

## 9. Work packages

**Who builds.** Claude through Claude Code. Gemini Neon through `agy --model gemini-4-neon-high` (listed by `agy models` on this Mac) or OpenCode's `google-ai-plan/gemini-4-neon`. The split below is a starting point: Claude takes the core, security and cloud work; Gemini Neon takes most of the UI. Two agents never own the same folder at once, and each works in its own git worktree.

**Every package ends with:** typecheck, lint and tests green → Sonnet 5.6 reviews the diff against this plan → fixes → merge. The contract in `packages/shared` changes only through a separate, reviewed commit.

### Phase 0: prove the risky parts

| WP | Work | Owner | Done when |
|---|---|---|---|
| 0A | Baseline commit, workspaces, CI, empty Tauri app, core ping, supervisor | Claude | App opens and shows the core's version |
| 0B | RPC contract, shared types, error codes, mock core for the UI | Claude | UI runs in a browser with mock data |
| 0C | Tokens and components from `styles.css` | Gemini Neon | Component page matches the designs |

**Spikes.** Each ends with a short note in `docs/decisions/`.

| Spike | Question | If it fails |
|---|---|---|
| S1 | Does the signed app with the Bun sidecar pass notarization and run its real workload? | Bundle the Bun runtime with plain JS |
| S2 | **Does typing work in the packaged app, including full screen?** | Stop. This is the reason for the project |
| S3 | Does the native test provider work on macOS? | Small manual script at each gate |
| S4 | Does `opencode session export` work with OpenCode closed, and after a session is compacted? | The shim saves a copy at capture time |
| S5 | Does Neon Auth's desktop sign-in work, with refresh? | Worker-hosted sign-in that hands the app a one-time code over loopback |

**Gate 0:** S1 and S2 pass.

### Phase 1: core

| WP | Work | Needs | Owner |
|---|---|---|---|
| 1A | SQLite, migrations, legacy import | 0B | Claude |
| 1B | GitHub client: timeouts, typed errors, head commit, tool lookup | 0B | Claude |
| 1C | Port transcripts, touches, discovery, chunks; OpenCode export reader | 0B | Gemini Neon |
| 1D | LLM hosts: catalogue, two adapters, model lists, keychain handoff | 0B | Claude |
| 1E | Briefs v2, chunk briefs, reviewer, repo tools | 1A to 1D | Claude |

### Phase 2: review window

Starts after 0B and 0C, against the mock core.

| WP | Work | Owner |
|---|---|---|
| 2A | Left pane, PR controls, empty states | Gemini Neon |
| 2B | Diff viewer (virtualized, highlighted), chunks, touched-by | Gemini Neon |
| 2C | Brief pane, steps, autopilot | Gemini Neon |
| 2D | Chat and composer, typing suite | Claude |
| 2E | Verdicts, change requests, submit preview | Gemini Neon |

**Gate 1: first usable build.** Real PR, real briefs, real chat, one host. Rey reviews one real PR end to end, with publishing disabled. Layout and feel are settled here, before Settings is built out.

### Phase 3: models and settings

| WP | Work | Needs | Owner |
|---|---|---|---|
| 3A | Settings → Models, onboarding 1 and 2, model picker | 1D | Gemini Neon |
| 3B | Remaining Settings sections, menu, tray | 0C | Gemini Neon |

### Phase 4: capture

| WP | Work | Needs | Owner |
|---|---|---|---|
| 4A | Hook script, inbox, OpenCode shim, installers, Agents settings, onboarding 3, notifications | 1A | Claude |

### Phase 5: publishing

| WP | Work | Needs | Owner |
|---|---|---|---|
| 5A | Submit reviews, self-review comment, secret scan, import, format compatibility | 1E, 2E | Claude |

**Gate 2: parity.** Every row in §6 passes. The app can replace the plugin.

### Phase 6: cloud

6A can start once S5 passes, alongside Phases 2 to 5. 6B comes after Gate 2.

| WP | Work | Needs | Owner |
|---|---|---|---|
| 6A | Worker, Neon schema and migrations, sign-in and consent pages, API, isolation tests | S5 | Claude |
| 6B | App sign-in, sync, context links, account and data deletion | 6A, Gate 2 | Claude |

**Gate 3:** a separate security review of sign-in, data isolation and links. Schema changes are tested on a Neon branch first.

### Phase 7: release

| WP | Work | Owner |
|---|---|---|
| 7A | Signing, notarization, DMG, updater, download hosting | Claude |
| 7B | Cutover: import the real data, replace the live hooks, remove the plugin entry, then delete `src/`, `gui/`, `scripts/` | Claude, with Rey |
| 7C | README, privacy page, hook and settings docs | Gemini Neon |
| 7D | Opus 5.6 audit of the whole app against §5, §6 and §7 | Opus 5.6 |

**Order at a glance**

```
0A 0B 0C + spikes ─ Gate 0 ─┬─ 1A 1B 1C 1D ─ 1E ─┐
                            ├─ 2A to 2E ─────────┴─ Gate 1 ─ 3A 3B 4A 5A ─ Gate 2 ─ 6B ─ Gate 3 ─ 7
                            └─ 6A (after S5) ───────────────────────────────────────┘
```

---

## 10. Risks

| Risk | Response |
|---|---|
| Notarization fails with the Bun sidecar | S1 comes first, with a fallback |
| Neon's OAuth server is in beta and changes | Isolated behind one module; the app works fully signed out |
| OpenCode, Antigravity or Claude change their transcript formats | Parsers skip what they do not recognise, and Settings shows the failure |
| Hosts differ in reasoning settings and streaming | Catalogue plus retry without the rejected setting; fixture streams per adapter |
| Private code or secrets are published by accident | Secret scan, exact preview, explicit Publish, sync off by default |
| Imported or PR content manipulates the reviewer | §4.8, author check, and tools that can only read |
| Model steps skip part of a diff | Code adds the uncovered hunks as a final step |
| Agents overwrite each other | Folder ownership, worktrees, contract changes in their own commits |

---

## 11. Needed from Rey

| Item | Needed by |
|---|---|
| OK to make the first commit. The repo has none, so there is no history to branch from | 0A |
| A GitHub repo for the code, CI and releases. There is no remote yet | 0A for CI |
| Bundle identifier | 0A |
| A signing identity: a Developer ID certificate is installed. Notarization credentials still need setting up | S1 |
| Keys for at least two hosts, one Claude and one OpenAI-compatible | 1D |
| A sandbox GitHub repo and a second GitHub account, to test third-party review | 5A |
| Confirm D5 (Cloudflare Worker in front of Neon), and a domain for it | 6A |
| Neon project, Cloudflare account, GitHub OAuth app | 6A |
| Confirm the cloud may hold readable review data, rather than end-to-end encrypted | 6A |

---

## 12. Definition of done

- [ ] All rows in §6 pass, with evidence linked from the audit.
- [ ] Every screen in §7 exists, including its empty and error states.
- [ ] The typing suite passes in WebKit, and typing passes in the packaged app.
- [ ] Two different hosts have completed a full review, one through each adapter.
- [ ] Real legacy data imported with matching counts, and the old files are unchanged.
- [ ] Hooks work with the app closed and with this checkout removed.
- [ ] Self-review publish and third-party approval pass on the sandbox repo.
- [ ] Cloud isolation tests and the security review pass; account deletion removes all data.
- [ ] Signed, notarized build installs on a clean account and updates itself.
- [ ] Sonnet 5.6 reviews recorded for each package; Opus 5.6 audit signed off.
