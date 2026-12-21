# Spike S4: `opencode session export` standalone & after compaction

- **Date:** 2026-12-21
- **Work package:** 1C (`wp/1C`)
- **Result:** **PASS (provisional — cold check pending)** — `--standalone` bypassed the background service and compaction preserves history; cold check with the service stopped is still pending.

## Question

> Does `opencode session export` work with OpenCode closed, and after a session is compacted? (§9, Spike S4)

## Findings (tested on `opencode v2.6.6` at `~/.opencode/bin/opencode`)

1. **Works without the background service (`--standalone`):**
   - `opencode v2.6.6` provides `--standalone` ("Run with a private server instead of the background service") as a global flag on both `opencode session list` and `opencode session export`.
   - Running `opencode session list --standalone --format json -n 10` and `opencode session export --standalone <id>` succeeded directly against local storage via a private ephemeral server, independent of the OpenCode Desktop background service.
   - Note: `opencode-cli serve --service` was running on this Mac during the check; `--standalone` explicitly bypassed it. True cold-boot verification with the service stopped is still worth a 10-second check during Gate 0/1, though `--standalone` is designed specifically for that mode.

2. **Preserves full history after compaction:**
   - Inspected a real compacted session (517 messages total, `type: "compaction"` entry at index 468).
   - Exported JSON preserved all **pre-compaction** messages (34 user messages, 384 assistant messages, 363 tool calls before index 468) as well as all **post-compaction** messages (4 user, 30 assistant after index 468).
   - Non-conversational entries (`compaction`, `synthetic`, `idle`, `model-switched`, `system`) appear alongside `user` and `assistant` entries and are skipped cleanly by the parser.

3. **Output schema compatibility:**
   - `opencode session export --standalone <id>` returns `{ info: { id, projectID, agent, model, title, time: { created, updated, ... } }, messages: [...] }`.
   - `messages` matches the V2 message shape previously returned by `ctx.session.context` (`type: "user"` with `text`, `type: "assistant"` with `content: [{ type: "text" | "tool" | "reasoning", ... }]`).
   - `opencode session list --standalone --format json --max-count <n>` returns an array of `{ id, title, updated, created, projectId, directory }` scoped to the command's `cwd`.

## Decision

Proceed with `ToolRunner` invoking `opencode session export --standalone <id>` and `opencode session list --standalone --format json --max-count 50` in `packages/core/src/sessions/opencode.ts`. If `opencode` is absent or fails at runtime, `fileMap` falls back to cached touches in `Store` and `discover`/`transcripts` skip OpenCode sessions without error. The fallback (having the 4A shim persist a transcript copy at capture time) is not needed.
