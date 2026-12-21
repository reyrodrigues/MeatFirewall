# INT: the assembled app window

## Works (against the mock core)

- Three-pane window with verdict bar, submit dialog and autopilot. One reducer owns PR, file, chunk, step and the on-screen `diffHash` (`src/app/reviewState.ts`); the diff pane is remounted per selection, so a late answer cannot give one file another's hash.
- Autopilot pauses for chat focus or text, the change composer, submit, the model picker, settings and typing in any field.
- Real settings (3A models, 3B screens), onboarding and model picker. Core failed / restarting, offline, empty, no-model and add-PR flows.
- Native menu: Add PR ⌘N, Find File ⌘F, Request Changes ⌘⇧M, Settings ⌘, and Edit. One action per key press.
- The production bundle holds no mock data (vite swaps `bridge/mock` and `mockSupervisor` for a stub).

## Tested

Desktop typecheck; vitest 235/235; Playwright WebKit 19/19 (`e2e/app`, smoke, screenshots); `cargo test` and `clippy` on the app crate; production build searched for mock fixture strings.

## Not proven

- The packaged app was never launched: native menu events, accelerator versus webview keydown order, links opening in the browser, the real core and the Keychain are untested.
- `e2e/chat` (its own config) was not run.
- **FIX-UI2 was still working and is not merged.** `shown`, `chunkBriefError`, `shownHeadSha`, `shownFiles`, `onGenerate` and `loading` are already passed. A trial merge of its tip (2e6c0b7) left `src/app` type-clean and its tests and WebKit suite green; its own submit dialogs did not yet type-check (`planHash`, `previewHash`).
- `DiffPane.test` "binary/no-diff" failed in two full vitest runs and passed alone and in later full runs: flaky under load.

## Workarounds in src/app

- Settings and publish options that nothing carries out (cloud, sync, cache clearing, export/import, updater, launch at login, menu bar, notifications) are hidden by label, with a sentence (`unavailable.ts`, `app.css`).
- Clicks DOM elements for ⌘⇧M, inserts "Ask why" text with `execCommand`, and reads the chat textarea to know whether it holds text: none of these panes offers a handle.
- Brief and chunk-brief data come from `useQuery`, not `useBriefs`/`useChunkBrief`, which kept old state across keys. Revisit after FIX-UI2.
- External links use `window.open` and the shell's new-window handler; an opener plugin would be a new dependency.
- Merged `worktree-agent-a931ed3ac3dd8ddc2` (bridge core status, `LeftPane` handle) before main had it. Edited `vite.config.ts` for the stub.

## Pane and bridge defects found

- `restartCore()`/`openLogs()` act on whichever `CoreProvider` rendered last; the window calls its own client instead.
- `ChatPane` takes no `draftStore` (drafts still share `localStorage`).
- Model catalogue shows a ⌘F hint with no handler.
- Core-stopped `LeftPane` unmounts its footer, so an overlay is used.
- `Cargo.lock` lists `libc` for the app crate, which `Cargo.toml` does not; building removes it (left as committed).

## Differences from the designs

- 01: native title bar, so no in-window traffic lights and the name appears twice in the app; model picker in the toolbar; brief header wraps to two rows and shows the model id; extra filter and "What changed"; long briefs scroll; autopilot bar overlaps the last diff lines.
- 02: extra chunk progress toolbar; all eight chunk cards listed; the open chunk scrolls inside its card.
- 04: 3A's card starts at step 1 (design 04 is step 2), with "Continue without briefs" below it.
- 05: close button and scrolling body; extra trimmed, unseen and secret-scan boxes; cloud choice replaced by a sentence.

Plan §7.2 words ⌘⇧M as "review window"; the task asked for change request, which is what it does.
