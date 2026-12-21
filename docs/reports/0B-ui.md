# 0B-ui: Tauri bridge, mock core, Playwright

## Using it (UI packages)

```tsx
import { CoreProvider, useCore, useQuery, useEvent } from "../../bridge/index.tsx"

const view = useQuery("prs.get", { prId })          // { data, error: AppError, loading, refetch }
useEvent("pr.updated", (e) => e.prId === prId && void view.refetch())
const core = useCore()                              // core.call / core.on / core.setConnectionKey
```

- `useQuery` does not refetch on events by itself. Changing the method or input clears `data`; only the newest request is applied. `{ enabled: false }` waits.
- `brief.updated` also carries chunk briefs: check `brief.chunkIndex`.
- **Browser:** `bun run ui`, then open `/?mock=<scenario>`. In a dev build outside Tauri the mock is the default. A packaged app uses it only with `?mock=`, and throws rather than fall back to it.
- **Component tests:** `<CoreProvider client={createMockCore({ latencyMs: 0 })}>` from `bridge/mock/index.ts`; `await mock.idle()` waits for background jobs.
- **E2e:** `window.__mfMock.pushCommit(prId, path?)` adds a commit (stale verdict, `head_moved`). `e2e/harness.html` + `harness.tsx` show how to mount a screen on its own.

| `?mock=` | What you get |
|---|---|
| `default` | Own PR (`acme-meatfirewall-1`, 10 files, partly reviewed, one stale verdict) and a second one by `@dana` (`acme-worker-412`) |
| `empty` | No PRs |
| `no-model` | No connections, not onboarded, no briefs for the main PR; `no_model` errors |
| `offline` | `stale: true`, GitHub and model calls fail |
| `error` | gh signed out (`&gh=missing`: not installed), one failed brief, chat answers fail |
| `self` | Own PR, everything approved: publishes as CONTEXT |
| `third-party` | `@dana`'s PR first, with imported context: publishes as APPROVE |
| `running` | Briefs 4 of 10 and advancing |
| `large` | Autopilot on `src/chunks.ts` (+812 −284, 8 chunks, 3 reviewed) |

Also `&latency=<ms>` (default 60) and `&briefMs=<ms>` (default 1500, or 0 when latency is 0, so `running` with `latency=0` needs `briefMs`).

## What works and how it was tested

- `bridge/tauri.ts`: the three commands and `core://event`; results and events checked with the zod contract; rejections become `AppError`. 4 unit tests with a fake `invoke`/`listen`.
- `bridge/mock/`: every method and event in `rpc.ts`, stateful. One test calls all methods, sees all events and requires each answer to equal its schema parse. Others check diffs, counts, hunk headers and step rows agree in every scenario.
- `bridge/index.tsx`: client choice, provider, hooks; tested for races, stale refetch, cleanup, StrictMode.
- `typecheck` clean, 31 vitest tests, 4 Playwright WebKit tests. `e2e/` and the Playwright config are outside `tsconfig.json`; they were type-checked by hand.
- The WebKit build (`webkit-2413`) appeared in the Playwright cache during this work; this package did not install it. A new machine needs `bunx playwright install webkit`.

## Not done or not proven

- The Tauri path has never run against the real shell or core. Command argument names, the event payload and the error shape are assumptions until 0A and INT connect them.
- `App.tsx` is a placeholder, so no real screen uses the bridge yet. The smoke test that loads `/` only looks for "MeatFirewall"; update it with the app.
- The mock is linked into the production bundle once the app imports the bridge. A dynamic import would remove it.
- The mock is simpler than the core: `chat.stop` stops the running answer and lets queued ones run; submit does not require every verdict; `prs.refresh` never changes the diff (use `pushCommit`); chunk step text is generic; agents and models are fixed samples.
- `mock/chunks.ts` is a copy of `src/chunks.ts` (`@ts-nocheck`). Replace it with the 1C export if the two drift.
- Nothing was compared with the design screenshots; there are no screens yet. `fixtures/0B-ui/` is unused because the data must be importable by the browser.

## Contract gaps (not changed)

1. `core_status` has no type. `createTauriClient().status()` returns `unknown`.
2. The shape of a rejected command is unspecified. Accepted: `{code, message, details?}`, JSON-RPC `{code, message, data: {code}}`, or a string.
3. `chat.stop` does not say what happens to queued messages; `chat.send` does not say which message it returns (mock: the person's).
4. `CoreClient.on` is synchronous but Tauri's `listen` is not: events in the first moments are lost (`TauriClient.ready` resolves when attached).

## For the integrator

- Wrap the app in `<CoreProvider>`.
- Rust: implement `core_call {method, params}`, `set_connection_key {connectionId, key}`, `core_status`, emit `core://event {method, params}`, and reject with `{code, message, details?}`. Allow event listening in the Tauri capabilities.
