# MeatFirewall for OpenCode Desktop

This is the first version, a plugin. The app that replaces it is described in [the main readme](../README.md).

A PR review harness for OpenCode Desktop. When a coding agent (Claude Code or OpenCode) opens a pull request, MeatFirewall captures the **authoring conversation** for that session — and gives you a three-panel review window where a reviewer LLM explains every diff *with the history that produced it*.

```
Claude Code hook ───┐
OpenCode plugin ────┤
Antigravity plugin ─┼──▶ Intake (local HTTP + disk registry)
                    │      {repo, PR#, branch, sessions[], transcripts}
                    ▼
        ┌───────────┴────────────┐
   Diff fetcher            Transcript normalizer
   (gh api / gh pr diff)   (Claude / OpenCode / Antigravity → unified)
        └───────────┬────────────┘
                    ▼
       Review window: files │ diff │ reviewer chat
       (+/- counts)  (focus)  (history-aware explanations)
```

- **Left panel** — changed files with lines added/removed and `◆N` = number of captured sessions that edited the file (`◆0` in amber = a change no captured session explains), PR picker, totals.
- **Middle panel** — the focused file's diff: virtualized unified view with line numbers and +/- coloring. (Rendered with plain UI nodes rather than the native `ui.diffView`: host build 2.6.6 panics in `rune-kit-core/src/diff/view.rs` on `Diff.FromPatch` documents — see Limitations.)
- **Touched by** strip (above the diff) — the sessions that edited the focused file: agent, session id, edit count, subagents, recency, and the instruction that started it. **Ask why** sends the reviewer a prompt grounded in that file's history.
- **Right panel** — chat with the `meatfirewall-reviewer` agent. It sees the PR metadata, the focused diff, the focused file's per-session history, and the authoring session transcript(s). Focusing a file updates its context automatically.

## Requirements

- **OpenCode Desktop (latest native build)** — the GUI targets plugin contract 1.22.
  Older Electron builds (≤ 2.4.x) use a different plugin API and will not load it.
  Download: <https://opencode.ai/update/api/latest/desktop/opencode/opencode-desktop-mac-arm64.dmg> (Apple Silicon; other platforms at <https://opencode.ai/docs/>)
- OpenCode CLI v2 (`opencode --version`)
- `gh` authenticated (`gh auth status`) — v1 fetches PRs from GitHub only
- Node 18+ (hook script), Bun (dev)

## Setup

```sh
bun install
```

### 1. Load the plugin in OpenCode

Add to `~/.config/opencode/opencode.json(c)` (already done on this machine):

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/MeatFirewall",
      "options": {
        // Fallback reviewer model for servers without a GUI choice. The GUI asks you to pick one on first open.
        "model": { "providerID": "alibaba-token-plan", "id": "qwen4-max" },
        // "intakePort": 47823
      }
    }
  ]
}
```

This loads the **server half** (intake, registry, reviewer agent, RPC) in every OpenCode server, including Desktop's own. Desktop picks up the **GUI half** from the same entry and asks to enable it on first run (capabilities: `server-rpc`, `windows`).

### 2. Hook Claude Code

```sh
bun run install-claude-hook     # merges into ~/.claude/settings.json, preserves existing hooks
bun run uninstall-claude-hook   # removes only MeatFirewall's handlers
```

Installs two handlers pointing at `scripts/claude-hook.mjs`:

| Event | Filter | What it does |
|---|---|---|
| `SessionStart` | — | indexes the session (id, transcript path, cwd) for multi-session association |
| `PostToolUse` | `Bash` | on `gh pr create`, extracts the PR URL and registers the PR with the current session **plus other recent sessions from the same project** |

The hook script writes directly to the disk registry, so captures work even when no OpenCode server is running. It always exits 0 and never blocks the agent. Restart Claude Code sessions after installing.

### 3. Hook Antigravity

```sh
bun run install-antigravity-hook     # needs the `agy` CLI on PATH
bun run uninstall-antigravity-hook
```

Generates a hooks-only Antigravity plugin (`plugin.json` + `hooks.json`), validates it with `agy plugin validate`, and installs it with `agy plugin install` into `~/.gemini/config/plugins/meatfirewall/`. It covers Antigravity Desktop, the `agy` CLI, and the IDE.

| Event | Filter | What it does |
|---|---|---|
| `SessionStart` | — | indexes the conversation (id, transcript path, cwd) |
| `PostToolUse` | `run_command` | on `gh pr create`, registers the PR with the conversation plus other recent sessions in the same project |

Antigravity's `PostToolUse` payload does not include the command output. The PR URL is resolved with `gh pr view` (honouring `--head`), falling back to this step's result in the conversation transcript; URLs from earlier steps are ignored. The hook always prints `{}` and exits 0. The hook command uses the absolute path of the `node` that ran the installer: re-run the installer if you move the repo or remove that Node version.

### 4. OpenCode captures itself

No extra setup: the server half watches `tool.execute.after` for `gh pr create` in OpenCode's own bash tool and registers the PR with the current session (and other recent sessions in the same project).

## Use

1. Open OpenCode Desktop. Click **Review** in the titlebar, press `⌘⇧M`, or run the `meatfirewall` command. It opens in a separate window. When the main window is in macOS full screen, it opens as a wide **PR Review** panel beside the current session instead, because macOS can't move or resize an auxiliary window over a full-screen space. *Open PR review in this window* and *Open PR review in a separate window* choose explicitly. The composer is single-line: Enter sends.
2. When an agent opens a PR, a toast announces the capture; the PR appears in the left panel.
3. Click a file → its diff renders in the middle and becomes the reviewer's focus.
4. Ask the reviewer things like:
   - *"Why was this change made?"*
   - *"Does the diff match what the user asked for in the session?"*
   - *"What's risky here?"*
5. The composer works like OpenCode's. The **model ⌄** control reopens the model picker; the choice is saved and applied to the review session on the next message. **■** stops a running answer, and messages sent while it runs are queued.
6. Files moved without content changes are grouped under a collapsed **Moved without changes (N)** section. Focusing one shows *old path → new path* instead of an empty diff, and the reviewer is told it's a pure move: it checks references to the old path, not contents. Renamed files show the name first and their origin (`← old/`) dimmed.
7. **Add PR** reviews any GitHub PR manually (no captured history). **Remove** forgets a PR. **Refresh** re-fetches from GitHub.

## Pre-review and autopilot

Before you open a PR, the reviewer model briefs every file. It reads the file's diff with its per-file authoring history and the user's opening instructions, then writes:
- a severity from 1 (trivial) to 5 (critical);
- what changed and why, citing session ids;
- whether the change matches the ask (matches / partly / diverges / unexplained);
- concerns;
- one note per diff step.

Low-touch files skip the model: pure moves, lockfiles, generated output and binaries.

- **Model:** the first time you open MeatFirewall, it asks you to choose the reviewer model (filterable list, plus effort level for models that have them). Nothing is briefed until you've chosen. Change it later from the composer's model control.
- **When it runs:** only when you open a PR in the window. Files whose diff is unchanged keep their brief, so reopening costs nothing. **Pre-review / Re-brief** in the file list redoes it with the current model. Capturing a PR never spends tokens. The run makes 3 model calls in parallel. Briefs are stored in `cache/<pr>/prereview.json`, and a lock file keeps several OpenCode servers from briefing the same PR twice.
- **File order:** least severe first, then the low-touch group at the bottom (collapsed). Each row shows its severity, a ▶ pointer on the current file, and a ✓ once it's reviewed.
- **Autopilot bar (under the diff):** ⏮ previous file, ▶/❚❚ play-pause, ↻ restart the file, ⏭ skip. Skip, back and the automatic advance only walk files that need review. Low-touch files are never stepped into: past the last real file, it starts over at the top. Click a low-touch file to look at it. A file gets 30 s, plus 0.15 s per changed line over 60 (up to 5 min). A large chunked file gets at least 20 s per chunk (up to 15 min). The time is split across diff steps by size. The diff scrolls to each hunk (or opens each chunk) and highlights it. When time runs out the file is marked reviewed and the next unreviewed one comes up. Position and reviewed files are remembered per PR.
- **Right pane:** the file's brief. The walkthrough step follows the autopilot; click a step to jump to it. Below the brief is the discussion about that file. Questions are asked against the brief, each message is tagged with its file, and only the focused file's thread is shown. Sending a message pauses the autopilot.
- **Verdicts:** **✓ Approve** or **✎ Changes** at the bottom of the file list. Request changes uses the composer text as the note, or asks for one. Either verdict moves on to the next undecided file. Once every non-low-touch file has a verdict, **Submit review…** shows the GitHub review it will publish: approve, or request changes listing each note. Nothing is sent to GitHub until you press **Publish**.
- **Self-review (your own PR):** GitHub won't let you approve your own PR, so approving does something else. It posts one long PR comment holding everything the reviewer learned: the authoring sessions and prompts, per-file briefs with diff hashes, the recent edit rationales for each file, your verdicts, the Q&A, and an optional summary you type in the composer. The comment has a readable table followed by a collapsed, machine-readable block, gzipped when large and trimmed to fit GitHub's comment limit. It is then resolved (minimized as "resolved") so it doesn't clutter the conversation. Approving again updates the same comment. If you requested changes on any file, your notes go up as a plain review comment instead.
- **Third-party review:** when you open someone else's PR, MeatFirewall first downloads the author's context comment, if there is one, into `cache/<id>/remote-context.json`. The pre-review and the chat then use it in place of the transcripts you don't have. Briefs whose diff hash still matches are reused directly, and the right pane shows "Using @author's review context". Approving publishes a normal GitHub approval.
- If a file's brief isn't ready yet, the autopilot waits for it.

## How it works

| Piece | Path | Notes |
|---|---|---|
| Server entry | `src/index.ts` | `Plugin.define`, RPC impl, bash-tool hook, intake, registry watcher |
| RPC contract | `src/rpc.ts` | `listPRs`, `getPR`, `getFileDiff`, `getFileSessions`, `focusFile`, `focusChunk`, `getChat`, `sendChat`, `addPR`, `removePR`, `refreshPR`, `getHistory`, `status`; events `prsChanged`, `chatUpdated` |
| Disk registry | `src/registry.ts` | `~/.local/share/meatfirewall/` — shared by every server instance and the standalone hook script; atomic writes; `MEATFIREWALL_HOME` overrides |
| GitHub | `src/github.ts` | `gh pr view`, `gh api …/files`, `gh pr diff`; 60s cache under `cache/<prId>/` |
| Transcripts | `src/transcripts.ts` | Claude JSONL + OpenCode messages → unified format; digest capped at ~80k chars (head + tail); unrelated sessions summarized |
| File touches | `src/touches.ts` | extract per-session file edits + intent, cache, map onto PR paths, render per-file history |
| File map | `src/filemap.ts` | loads touches for a PR's sessions through the plugin context |
| Chunks | `src/chunks.ts` | splits large-file diffs into review chunks (packed hunks, paired replace slices) |
| Reviewer | `src/reviewer.ts` | read-only agent (edit/bash denied); per-PR session; context seeded via instruction entries `pr-context`, `authoring-history`, `focused-diff` |
| Intake HTTP | `src/intake.ts` | `127.0.0.1:47823` — `POST /hook/claude`, `POST /hook/generic`, `GET /health`; second server instance skips the port and shares the registry |
| GUI | `gui/` | contract 1.22 window half: auxiliary review window, main-window panel, titlebar item, commands, settings page |
| Claude hook | `scripts/claude-hook.mjs` | self-contained, zero-dependency |
| Antigravity hook | `scripts/antigravity-hook.mjs` + `install-antigravity-hook.mjs` | self-contained; installed as an Antigravity plugin |
| Antigravity transcripts | `src/antigravity.ts` | `brain/<id>/.system_generated/logs/transcript.jsonl` → messages + touches; subagent discovery |

Multiple OpenCode processes (CLI service + Desktop) both load the plugin; one owns the intake port, both read the same registry and watch it for changes.

## File → session tracking

Each PR file is linked to the authoring sessions that modified it, so the reviewer is questioned with the history that is actually relevant to that file.

- **Source of truth is the transcript.** Every file-editing tool call is extracted: Claude `Edit`/`Write`/`MultiEdit`/`NotebookEdit` (main JSONL **and** `<session>/subagents/agent-*.jsonl`), OpenCode `edit`/`write`/`patch`, and Antigravity `edit_file`/`write_file` (plus the older `replace_file_content`/`multi_replace_file_content`/`write_to_file`). Edits whose tool result was an error are dropped. No extra hooks are needed, and PRs captured earlier work too.
- **Antigravity subagents** (swarm workers) are separate conversations. Their parent links come from `~/.gemini/<app>/conversation_summaries.db` (read-only, via the `sqlite3` CLI), and their edits are attributed to the parent conversation, labelled `@agent-name`. A subagent's instruction is the `[Message]` its parent sent it.
- **Intent is kept with each edit:** the user instruction in effect, what the agent said right before the tool call, and an old/new snippet.
- **Shell edits** (`sed -i`, `mv`, `rm`, `git mv/checkout`, formatters with `--write`/`--fix`, `> file` redirects) count only when the writing part of the command names the PR path. For redirects only the target counts, so `curl … '{"path":"a.ts"}' > /tmp/out` does not. Heredoc bodies are ignored.
- **Path matching** resolves absolute tool paths against the git root of the session's cwd and of the PR directory, so worktrees and sessions started outside the repo line up with GitHub's repo-relative paths. Renames match either side. A longest-suffix match is the fallback when no root resolves (e.g. a deleted worktree).
- **Cache:** `<home>/touches/<agent>-<session>.json`, keyed by transcript size/mtime (Claude) or `time.updated` (OpenCode). Derived data, safe to delete.

What the reviewer gets:

| Context entry | Content |
|---|---|
| `authoring-history` | sessions that edited ≥1 PR file in full; other same-project sessions as one-liners (first ask). Falls back to everything in full if no file could be linked. |
| `focused-file-history` | for the focused file only: each session → each edit with instruction, rationale, change. Or an explicit "no captured session edited this file" warning. |

RPC: `getFileSessions({prId, path})` returns the sessions for one file (with `transcriptPath` and per-edit touches); `getPR` adds `files[].sessionCount` and `pr.sessions[].touchedFiles`.

## Large files: chunk-by-chunk review

A file with more than **1,000 changed lines** (additions + deletions) is reviewed chunk by chunk, not as one diff (`src/chunks.ts`).

- **Chunks** are about 200 diff rows each. Small neighbouring hunks are packed together. A big replace block is split in **pairs**: each chunk shows a slice of the removed lines next to the slice that replaced it, never "deletions now, replacement three chunks later". Every chunk is a valid unified diff with proper `@@` headers; applied in order, the chunks reproduce the new file exactly.
- **GUI:** chunks start **collapsed** (header with `+/-` counts). The current chunk is expanded and scrolled into view; reviewed chunks stay expanded with a ✓. **Reviewed → next** marks the current chunk and jumps to the next pending one; **Prev** goes back; clicking any chunk header jumps there. The file list shows progress (`3/8`).
- **Reviewer context** holds only the current chunk, plus a map of all chunks with their status (reviewed / reviewing / pending). `focused-file-history` is filtered to the edits whose snippets match the chunk's changed lines, falling back to the whole file's history (with a note) when none match.
- **Progress** is saved in the PR record (`progress[path] = {current, reviewed, total}`), so it survives restarts. It resets if the chunk count changes, e.g. after new commits.

RPC: `getFileDiff` returns `large`, `chunks[]` (`ranges` = diff-line ranges) and `progress`; `focusChunk({prId, path, index, markReviewed?})` moves the review.

## Development

```sh
bun run typecheck                              # server half
./node_modules/.bin/tsc --noEmit -p gui/tsconfig.json   # GUI half
bun run simulate-hook -- session-start --cwd /path --session demo
bun run simulate-hook -- pr-create --url https://github.com/o/r/pull/1 --cwd /path --session demo
```

Desktop with hot reload (no enable prompt for this launch):

```sh
opencode-desktop --plugin-dir ./gui --plugin-hot
```

RPC from the CLI (note the `location` param and `{"input": …}` wrapper):

```sh
opencode api post "/api/rpc/meatfirewall/status?location[directory]=$PWD" --data '{"input":{}}'
```

## Limitations / roadmap

- **GitHub only** (v1). GitLab/`glab` and local-branch reviews are future adapters over the same registry.
- **Antigravity**: the transcript format and the JSON-encoded tool arguments are undocumented and may change between Antigravity versions. Subagent discovery needs the `sqlite3` CLI (preinstalled on macOS).
- PRs opened through MCP GitHub tools (not `gh`) are not detected yet.
- Very long histories are truncated head+tail in the reviewer context; a transcript-search tool for the reviewer is planned (per-file history already narrows this a lot).
- File tracking sees edits made through agent tools and recognizable shell writes. Files changed by opaque scripts (codegen, `npm run …`), by humans, or by uncaptured sessions show as `◆0`.
- Session *discovery* is still by working directory + 14 days. Sessions in other directories that edited the repo (e.g. worktrees with no SessionStart record) are not attached yet.
- The GUI requires the native Desktop build; the legacy Electron desktop plugin API is not targeted.
- **Host bug (2.6.6)**: `ui.diffView` + `Diff.FromPatch` can panic the app (`rune-kit-core/src/diff/view.rs:409`, `index_out_of_bounds`; fault log in `~/Library/Logs/opencode-rune.stable/last-fault.txt`). MeatFirewall renders diffs with its own virtualized line view until this is fixed upstream; native split/unified rendering can be re-enabled afterwards.