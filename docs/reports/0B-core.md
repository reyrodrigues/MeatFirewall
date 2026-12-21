# 0B-core: RPC server, handlers, event bus

Code in `packages/core/src/server`, tests in `packages/core/test/server` (`bun test`: 48 pass; `typecheck` clean).

## What works
- `transport.ts`: JSON-RPC 2.0, one message per line. Split/huge/malformed lines, concurrent requests, drain, closed pipe, 120 s timeout (not on `submit.*`).
- `dispatch.ts`: zod on input and output; a missing handler is a compile error; host methods in their own map.
- `events.ts`: validated events, `chat.delta` coalesced (30 ms) and always flushed before any other event.
- `handlers.ts`, `prs.ts`, `config.ts`: every method. `services.ts` holds `ReviewService` (1E), `PublishService` (5A), `CaptureService` (4A).
- Reusable by 1E/5A: `lowTouchReason(file, diff, patterns)`, `orderFiles(rows, briefs)`.

## Wire format (0A and 0B-ui must match)
- Request `{"jsonrpc":"2.0","id":1,"method":"prs.get","params":{…}}`. Batches are rejected.
- Error `{"error":{"code":-32000,"message":"…","data":{"code":"<ErrorCode>"}}}` for every failed request, internal ones included (as 0A expects; no `details` is sent). Protocol faults use -32700, -32600, -32601 and -32602, also with `data.code`.
- The server finishes on stdin EOF, within about 10 s at worst; `main.ts` must then exit.
- Event: a notification whose `method` is the event name, `{"jsonrpc":"2.0","method":"chat.delta","params":{…}}`.
- Rust must not relay `host.*` from the webview; the core cannot tell who sent a line.

## Behaviour to know
- A verdict takes the hash of the diff last sent by `files.diff`, else by `prs.get`, else a fresh one. So after new commits the UI must refetch `files.diff`, or a re-approval stays stale.
- If GitHub is unreachable and no diff is cached, verdicts show as stale and new ones are refused. If GitHub refuses the diff (`github` error), hashes come from the API patches, as the plugin does.
- `reviewed` is not reset when a diff changes. A brief for an older diff ranks as unbriefed.
- `settings.update` replaces whole top-level objects (the contract says shallow merge).
- Model lists are cached 24 h; after a restart the first `models.list` refetches (keys arrive again).

## For the integrator: `packages/core/src/main.ts`
Names on the right of the `import`s for other packages are placeholders: use what 1A-1E, 4A and 5A export.

```ts
import { claimStdout, createStderrLogger, CoreEventBus, createHandlers, createDispatcher, serve, errorInfo } from "./server/index.ts"

const output = claimStdout()                 // first, before anything can print
const logger = createStderrLogger()
process.on("uncaughtException", (e) => { logger.error("uncaught", errorInfo(e)); process.exit(1) })  // Rust restarts
process.on("unhandledRejection", (e) => logger.error("unhandled", errorInfo(e)))

const clock = { now: () => Date.now() }
const events = new CoreEventBus(logger)
const home = process.env.MEATFIREWALL_HOME || join(homedir(), ".local", "share", "meatfirewall")
const store = openStore(home, clock)                                  // 1A, incl. legacy import
const tools = createToolRunner({ overrides: () => store.getSettings().toolPaths })  // 1B
const github = createGitHub({ tools, store, clock })                  // 1B
const sessions = createSessions({ store, tools })                     // 1C
const diff = diffTools                                                // 1C
const llm = createLlm({ store, logger })                              // 1D
const remoteContext = createRemoteContextReader(store)                // 5A
const reviews = createReviewService({ store, github, sessions, diff, llm, remoteContext, events, clock, logger, tools })  // 1E
const publish = createPublishService({ store, github, sessions, diff, reviews, clock, logger, events })  // 5A
const capture = createCaptureService({ store, events, clock, logger, tools })  // 4A

let server: ReturnType<typeof serve>
const core = createHandlers({
  store, github, tools, sessions, diff, llm, remoteContext, reviews, publish, capture, clock, logger, events,
  version: VERSION, home, shutdown: () => server.close(),
})
const dispatch = createDispatcher({ handlers: core.handlers, hostHandlers: core.hostHandlers, logger })
server = serve({ input: process.stdin, output, dispatch, events, logger })
// start 4A's inbox drain here
await server.done
store.close()
process.exit(0)
```

`ToolRunner` has no "forget" call, so it must re-read the overrides (and re-check a missing tool) on each `resolve`, or `tools.status {recheck}` will show old paths.

## Not proven
- Nothing has run against the real store, GitHub client, sessions, LLM or services: fakes only, and no `main.ts` yet.
- Backpressure is tested with a fake stream, plus one real-process test with large replies and a delayed reader. Not tested through Rust.
- Queued output has no hard cap: events keep queueing if the client stops reading.
- `prs.get` reads all transcripts on each call to find `firstAsk`; 1C may need to cache.
- A timed-out request keeps running and may still take effect.

## Contract gaps (`CONTRACT:` on the board)
1. `verdicts.set` should carry the `diffHash` the person saw, and `files.diff` should return it.
2. Event framing is not stated in `rpc.ts`.
3. `GitHub`'s `stale: true` has no cause, so "offline" is assumed (or `tool_missing`); a signed-out `gh` with cached data reads as offline.
4. `ToolRunner` has no cache reset.
