/** A stateful, in-browser stand-in for the core. Everything it returns satisfies the zod contract. */
import {
  codeHostOf,
  parseMRUrl,
  canChat,
  AppError,
  chunkDiff,
  defaultSettings,
  diffLines,
  fileLines,
  nearestLine,
  placeRange,
  isLargeFile,
  isPureRename,
  methods,
  searchPR,
  toAppError,
  settings as settingsSchema,
  type BlameRange,
  type Brief,
  type BriefsState,
  type ChatMessage,
  type Connection,
  type ContextPreview,
  type CoreClient,
  type DiffChunk,
  type EventName,
  type EventPayload,
  type FileRow,
  type FileState,
  type FoundPR,
  type HostThread,
  type Input,
  type LineComment,
  type Method,
  type ModelInfo,
  type ModelRef,
  type Output,
  type PRRecord,
  type PRView,
  type Settings,
  type SubmitPlan,
} from "@meatfirewall/shared"
import { countLines, hashText } from "./diff.ts"
import {
  addedPR,
  BLAME,
  FOUND_PRS,
  MERGED_PR,
  HOST_THREADS,
  JUDGED,
  MAIN_PR,
  T0,
  WORKER_PR,
  WRITTEN_CONTEXT,
  type MockFile,
  type MockPR,
} from "./fixtures.ts"
import { readOptions, type MockOptions, type Scenario } from "./scenarios.ts"

export interface MockCore extends CoreClient {
  readonly scenario: Scenario
  /** Resolves when no background job (briefs, chat, prefetch) is left. */
  idle(): Promise<void>
  /** Simulates a new commit that changes one file, so verdicts go stale and the head moves. */
  pushCommit(prId: string, path?: string): void
  /** Sends an event as the core would, for tests. */
  emit<E extends EventName>(event: E, payload: EventPayload<E>): void
}

/** The lines a diff adds, by their number in the new file. */
function addedLines(diff: string): number[] {
  const rows = diff.split("\n")
  return diffLines(diff)
    .filter((l) => rows[l.row]!.startsWith("+"))
    .map((l) => l.line)
}

interface FileData extends MockFile {
  state: FileState
  brief?: Brief
  chunkBriefs: Map<number, Brief>
}

interface PRData {
  source: MockPR
  record: PRRecord
  headSha: string
  files: Map<string, FileData>
  messages: ChatMessage[]
  comments: LineComment[]
  /** Already on GitHub. */
  threads: HostThread[]
  judged?: boolean
  /** The review last posted from here: only a repeat of that one is a duplicate. */
  lastReview?: string
  job: { status: BriefsState["status"]; done: number; total: number; error: string | null }
  chat: { queue: ChatMessage[]; running?: AbortController; models: Map<string, ModelRef>; mayMove: Set<string> }
}

type Handlers = { [M in Method]: (input: Input<M>) => Output<M> | Promise<Output<M>> }

const MODEL: ModelRef = { connectionId: "conn-anthropic", modelId: "claude-sonnet-5-6", effort: "high" }
const BODY_LIMIT = 65_536

const isLow = (f: MockFile) => f.lowTouchReason !== undefined
const counts = (f: MockFile) => countLines(f.diff ?? "")
const diffHashOf = (f: MockFile) => hashText(`${f.path}\n${f.diff ?? ""}`)
const large = (f: MockFile) => isLargeFile(counts(f))
const stale = (f: FileData) => f.state.verdict !== undefined && f.state.verdict.diffHash !== diffHashOf(f)

export function createMockCore(options: MockOptions = {}): MockCore {
  const { scenario, latencyMs, briefMs, ghMissing } = readOptions(options)
  const offline = scenario === "offline"
  const broken = scenario === "error"
  const noModel = scenario === "no-model" || scenario === "new"
  /** The `new` scenario: signed in once the person has been to a terminal, that is, at the first recheck. */
  let signedIn = scenario !== "new"

  // Deterministic: starts at T0 and moves one second per reading.
  let ticks = 0
  const now = () => T0 + ++ticks * 1000

  const listeners = new Map<EventName, Set<(payload: never) => void>>()
  const emit = <E extends EventName>(event: E, payload: EventPayload<E>) => {
    for (const cb of [...(listeners.get(event) ?? [])]) {
      try {
        ;(cb as (p: EventPayload<E>) => void)(structuredClone(payload))
      } catch (err) {
        console.error(`A "${event}" listener failed`, err)
      }
    }
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const jobs = new Set<Promise<void>>()
  const background = (job: () => Promise<void>) => {
    const p: Promise<void> = sleep(latencyMs)
      .then(job)
      .catch((err) => console.error("Mock job failed", err))
      .finally(() => jobs.delete(p))
    jobs.add(p)
  }

  // ---------------------------------------------------------------- state

  let settings: Settings = defaultSettings()
  settings.onboarded = !noModel
  settings.introduced = scenario !== "first-run"
  settings.reviewerModel = noModel ? null : { ...MODEL }

  const connections = new Map<string, Connection>()
  if (!noModel) {
    const add = (c: Omit<Connection, "createdAt">) => connections.set(c.id, { ...c, createdAt: T0 - 86_400_000 })
    add({
      id: "conn-anthropic",
      name: "Claude",
      kind: "anthropic",
      presetId: "anthropic",
      baseUrl: "https://api.anthropic.com",
      hasKey: true,
      lastTest: { at: T0 - 120_000, ok: true, latencyMs: 212 },
    })
    add({
      id: "conn-fireworks",
      name: "Fireworks",
      kind: "openai-compatible",
      presetId: "fireworks",
      baseUrl: "https://api.fireworks.ai/inference/v1",
      hasKey: true,
      zdrOnly: true,
    })
    add({
      id: "conn-ollama",
      name: "Ollama",
      kind: "openai-compatible",
      presetId: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      hasKey: false,
      maxParallel: 1,
    })
  }

  const model = (
    connectionId: string,
    id: string,
    name: string,
    contextWindow: number | null,
    efforts: string[],
    tools: boolean | null,
  ): ModelInfo => ({
    connectionId,
    id,
    name,
    contextWindow,
    maxOutput: contextWindow === null ? null : 64_000,
    efforts,
    defaultEffort: efforts.includes("high") ? "high" : null,
    tools,
  })
  const FIVE = ["low", "medium", "high", "xhigh", "max"]
  const catalogue: Record<string, ModelInfo[]> = {
    "claude-code": [
      model("", "opus", "Claude Opus (latest)", null, FIVE, false),
      model("", "sonnet", "Claude Sonnet (latest)", null, FIVE, false),
    ],
    anthropic: [
      model("", "claude-opus-5-6", "Claude Opus 5.6", 1_000_000, FIVE, true),
      model("", "claude-sonnet-5-6", "Claude Sonnet 5.6", 1_000_000, FIVE, true),
      model("", "claude-haiku-5-5", "Claude Haiku 5.5", 200_000, [], true),
    ],
    fireworks: [model("", "accounts/fireworks/models/deepseek-v4p1", "DeepSeek V4.1", 128_000, ["low", "medium", "high"], true)],
    ollama: [model("", "qwen3-coder:32b", "Qwen3 Coder 32B", null, [], null)],
  }

  const prs = new Map<string, PRData>()
  let cacheCleared = false
  /** Repositories whose reviews by colleagues were imported, and when. */
  const peers = new Map<string, number>()
  const peerState = new Map<string, { reading?: number; failed?: string }>()
  const peerName = (r: { owner: string; repo: string; host?: string }) => `${r.host ? `${r.host}/` : ""}${r.owner}/${r.repo}`
  /** Left out for GitHub, as in the protocol. */
  const hostOf = (url: string) => (codeHostOf(url).kind === "gitlab" ? codeHostOf(url).host : undefined)
  const peerRepos = () => ({
    repos: [...new Map([...prs.values()].map((p) => [peerName({ ...p.record, host: hostOf(p.record.url) }), p.record])).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, r]) => {
        const at = peers.get(name) ?? null
        return {
          owner: r.owner,
          repo: r.repo,
          host: hostOf(r.url),
          at,
          comments: at === null ? 0 : 214,
          people: at === null ? [] : ["mira", "jonas", "ada-l", "teo", "ines"],
          ...peerState.get(name),
        }
      }),
  })

  const makePR = (source: MockPR, createdAt: number): PRData => {
    const files = new Map<string, FileData>()
    for (const f of source.files)
      files.set(f.path, { ...structuredClone(f), state: { path: f.path, reviewed: false }, chunkBriefs: new Map() })
    return {
      source,
      headSha: hashText(source.id).repeat(5),
      files,
      messages: [],
      comments: [],
      threads: structuredClone(source.id === MAIN_PR.id ? HOST_THREADS : []),
      job: { status: "idle", done: 0, total: files.size, error: null },
      chat: { queue: [], models: new Map(), mayMove: new Set() },
      record: {
        id: source.id,
        url: source.url ?? `https://github.com/${source.owner}/${source.repo}/pull/${source.number}`,
        owner: source.owner,
        repo: source.repo,
        number: source.number,
        agent: source.agent,
        directory: source.directory,
        branch: source.headRef,
        sessions: source.sessions.map(({ firstAsk: _, ...ref }) => ref),
        reviewModel: noModel ? undefined : { ...MODEL },
        createdAt,
        updatedAt: createdAt,
      },
    }
  }

  const rank = (f: FileData) => (isLow(f) ? 100 : (f.brief?.severity ?? 3))
  /** What the model found nothing to review in, once it has read everything. */
  const skipped = (pr: PRData, f: FileData) => ranked(pr) && !isLow(f) && !f.state.verdict && Object.hasOwn(WRITTEN_CONTEXT.skip!, f.path)
  const ranked = (pr: PRData) => noContext(pr) && pr.job.status === "done"
  const orderOf = (pr: PRData) => {
    const place = (f: FileData) => (isLow(f) || skipped(pr, f) ? 100 : ranked(pr) ? WRITTEN_CONTEXT.order!.indexOf(f.path) : rank(f))
    return [...pr.files.values()].sort((a, b) => place(a) - place(b)).map((f) => f.path)
  }

  const chunksOf = (f: FileData): DiffChunk[] => (f.diff !== null && large(f) ? chunkDiff(f.diff).chunks : [])

  const imported = (pr: PRData) => pr.source.author !== "sam" && scenario !== "no-context"
  const noContext = (pr: PRData) => pr.source.author !== "sam" && scenario === "no-context"
  const commentUrl = (pr: PRData, id = 1001) => `${pr.record.url}#issuecomment-${id}`

  const makeBrief = (pr: PRData, f: FileData, origin: Brief["origin"] = "local"): Brief => {
    const low = isLow(f)
    const chunks = chunksOf(f)
    return {
      v: 2,
      path: f.path,
      lowTouch: low,
      lowTouchReason: f.lowTouchReason,
      severity: low ? 0 : f.severity,
      title: f.title,
      what: f.what,
      why: f.why,
      intent: f.intent,
      concerns: [...f.concerns],
      concernRows: f.concerns.map(() => structuredClone(f.steps[0]?.rows ?? [])),
      steps: structuredClone(f.steps),
      remarks:
        !low && peers.has(`${pr.record.owner}/${pr.record.repo}`) && f.steps[0]
          ? [
              {
                author: "mira",
                text: "The timeout is a bare number again. Give it a name that says the unit.",
                said: "Can we name these? I never know whether 30000 is seconds or milliseconds.",
                url: `${pr.record.url}#discussion_r1`,
                rows: structuredClone(f.steps[0].rows),
              },
            ]
          : undefined,
      chunkTitles: chunks.length ? chunks.map((c) => f.chunkNames?.[c.index % f.chunkNames.length] ?? `Part ${c.index + 1}`) : undefined,
      sessions: f.links.map((l) => l.sessionId),
      diffHash: diffHashOf(f),
      model: low ? undefined : (pr.record.reviewModel?.modelId ?? MODEL.modelId),
      origin,
      importedFrom: origin === "imported" ? commentUrl(pr) : undefined,
      createdAt: now(),
    }
  }

  const failedBrief = (pr: PRData, f: FileData): Brief => ({
    ...makeBrief(pr, f),
    title: "",
    what: "",
    why: "",
    intent: "unexplained",
    concerns: [],
    steps: [],
    error: offline ? "Can't reach the model host. Check your connection." : "The model host rejected the request (401). Check the API key.",
  })

  const setVerdict = (f: FileData, verdict: "approved" | "changes", note?: string, diffHash = diffHashOf(f)) => {
    f.state = { ...f.state, reviewed: true, reviewedHash: diffHash, verdict: { verdict, note, at: now(), diffHash } }
  }

  const finishBriefs = (pr: PRData, paths = [...pr.files.keys()]) => {
    for (const path of paths) {
      const f = pr.files.get(path)!
      f.brief = makeBrief(pr, f, imported(pr) && path !== "src/queue.ts" && path !== "README.md" ? "imported" : "local")
    }
    pr.job = { status: "done", done: pr.files.size, total: pr.files.size, error: null }
  }

  // ---------------------------------------------------------------- seeding

  const seed = () => {
    if (scenario === "empty" || scenario === "new" || scenario === "checking") return
    const main = makePR(MAIN_PR, T0 - 3 * 3_600_000)
    const worker = makePR(WORKER_PR, T0 - 2 * 3_600_000)
    const list = scenario === "third-party" || scenario === "no-context" ? [worker, main] : [main, worker]
    for (const pr of list) prs.set(pr.record.id, pr)
    finishBriefs(worker)
    if (noModel) return
    finishBriefs(main)

    const f = (path: string) => main.files.get(path)!
    main.record.autopilotPath = "src/reviewer.ts"
    for (const path of ["scripts/simulate-hook.mjs", "src/detect.ts", "src/context.ts"]) setVerdict(f(path), "approved")
    // Given for an older diff: shows "Changed since your verdict".
    setVerdict(f("src/prereview.ts"), "approved", undefined, "0ld0d1ff")
    const big = f("src/chunks.ts")
    big.state.progress = { current: 3, reviewed: [0, 1, 2], total: chunksOf(big).length }
    big.chunkBriefs.set(3, chunkBrief(main, big, 3))

    const reviewer = f("src/reviewer.ts")
    const chat = (role: "user" | "assistant", text: string): ChatMessage => ({
      id: `msg-${ticks}`,
      prId: main.record.id,
      path: reviewer.path,
      role,
      text,
      status: "done",
      model: { ...MODEL },
      createdAt: now(),
    })
    main.messages.push(
      chat("user", "What if the stored session was deleted?"),
      chat(
        "assistant",
        "On a deleted session, `isSessionGone` returns true and we clear `reviewSessionId`, so a fresh session is created in the requested model.",
      ),
    )

    if (scenario === "large") {
      main.record.autopilotPath = big.path
    } else if (scenario === "self") {
      for (const file of main.files.values()) if (!isLow(file)) setVerdict(file, "approved")
      big.state.progress = {
        current: big.state.progress.total - 1,
        reviewed: chunksOf(big).map((c) => c.index),
        total: big.state.progress.total,
      }
      main.messages.splice(0)
    } else if (scenario === "running") {
      const done = orderOf(main).slice(0, 4)
      for (const file of main.files.values()) if (!done.includes(file.path)) file.brief = undefined
      for (const file of main.files.values()) file.state = { path: file.path, reviewed: false }
      main.job = { status: "running", done: done.length, total: main.files.size, error: null }
      background(() =>
        runBriefs(
          main,
          [...main.files.keys()].filter((p) => !done.includes(p)),
        ),
      )
    } else if (broken) {
      const bad = f("gui/state.ts")
      bad.brief = failedBrief(main, bad)
      main.job = {
        status: "error",
        done: main.files.size - 1,
        total: main.files.size,
        error: "1 brief failed. Check the API key and try again.",
      }
    }
  }

  function chunkBrief(pr: PRData, f: FileData, index: number): Brief {
    const chunk = chunksOf(f)[index]!
    const title = f.chunkNames?.[index % f.chunkNames.length] ?? `Part ${index + 1}`
    const steps = chunk.ranges.map(([from, to], i) => ({
      title: i === 0 ? `Review ${title}` : "Check the matching replacement",
      note: `Rows ${from + 1} to ${to} of the diff.`,
      rows: [[from, to - 1] as [number, number]],
    }))
    return {
      ...makeBrief(pr, f),
      chunkIndex: index,
      chunkTitles: undefined,
      title,
      what: `Chunk ${index + 1}: +${chunk.additions} −${chunk.deletions}.`,
      why: `Chunk ${index + 1} is part of the rewrite of how a large change is split (ses_d66f…, "review diff by diff").`,
      steps,
      diffHash: hashText(f.diff!.split("\n").slice(chunk.startLine, chunk.endLine).join("\n")),
    }
  }

  async function runBriefs(pr: PRData, paths: string[]) {
    const progress = () => emit("briefs.progress", { prId: pr.record.id, status: pr.job.status, done: pr.job.done, total: pr.job.total })
    progress()
    for (const path of paths) {
      await sleep(briefMs)
      const f = pr.files.get(path)
      if (!f || !prs.has(pr.record.id)) continue
      if (broken || offline) {
        // A failed retry never replaces a brief that worked.
        if (!f.brief || f.brief.error) f.brief = failedBrief(pr, f)
        pr.job.error = "Some briefs failed. Check the model connection and try again."
      } else f.brief = makeBrief(pr, f)
      pr.job.done++
      emit("brief.updated", { prId: pr.record.id, brief: f.brief })
      progress()
    }
    pr.job.status = pr.job.error ? "error" : "done"
    progress()
    emit("pr.updated", { prId: pr.record.id })
    if (settings.notifications.briefsDone) emit("toast", { kind: "info", title: "Briefs ready", description: pr.source.title })
  }

  // ---------------------------------------------------------------- helpers

  const getPR = (id: string): PRData => {
    const pr = prs.get(id)
    if (!pr) throw new AppError("not_found", "That pull request is no longer in MeatFirewall.")
    return pr
  }
  const getFile = (pr: PRData, path: string): FileData => {
    const f = pr.files.get(path)
    if (!f) throw new AppError("not_found", `${path} is not part of this pull request.`)
    return f
  }
  const githubError = (): AppError | null => {
    if (offline) return new AppError("offline", "Can't reach GitHub. You're seeing the last saved copy.")
    if (broken)
      return ghMissing
        ? new AppError("tool_missing", "GitHub CLI (gh) was not found. Install it, or set its path in Settings.")
        : new AppError("gh_unauthenticated", "GitHub CLI is signed out. Run `gh auth login`, then refresh.")
    return null
  }
  const requireGitHub = () => {
    const err = githubError()
    if (err) throw err
  }
  const requireModel = (override?: ModelRef): ModelRef => {
    const ref = override ?? settings.reviewerModel
    if (!ref || !connections.has(ref.connectionId)) throw new AppError("no_model", "Choose a reviewer model first.")
    return ref
  }

  const touch = (pr: PRData) => {
    pr.record.updatedAt = now()
    emit("pr.updated", { prId: pr.record.id })
  }

  const rowOf = (pr: PRData, f: FileData): FileRow => ({
    path: f.path,
    previousPath: f.previousPath ?? null,
    status: f.status,
    ...counts(f),
    hasDiff: f.diff !== null,
    sessionCount: scenario === "no-context" ? 0 : f.links.length,
    sessionIds: scenario === "no-context" ? [] : f.links.map((l) => l.sessionId),
    large: large(f),
    pureRename: isPureRename({ status: f.status, ...counts(f) }, f.diff ?? undefined),
    lowTouch: isLow(f) || skipped(pr, f),
    lowTouchReason: skipped(pr, f) ? `${WRITTEN_CONTEXT.skip![f.path]}, says your model` : (f.lowTouchReason ?? null),
    skipped: skipped(pr, f),
    diffHash: diffHashOf(f),
    reviewed: f.state.reviewed && (f.state.reviewedHash ?? f.state.verdict?.diffHash ?? diffHashOf(f)) === diffHashOf(f),
    verdict: f.state.verdict ?? null,
    verdictStale: stale(f),
    progress: f.state.progress ?? null,
  })

  const totals = (pr: PRData) =>
    [...pr.files.values()].reduce(
      (t, f) => ({ additions: t.additions + counts(f).additions, deletions: t.deletions + counts(f).deletions }),
      { additions: 0, deletions: 0 },
    )

  const view = (pr: PRData): PRView => {
    const s = pr.source
    const err = githubError()
    const files = [...pr.files.values()]
    const alone = noContext(pr)
    return {
      pr: pr.record,
      details: {
        title: s.title,
        body: s.body,
        state: pr.record.url === MERGED_PR ? "MERGED" : "OPEN",
        headRef: s.headRef,
        baseRef: s.baseRef,
        headSha: pr.headSha,
        baseSha: hashText(`${s.id}-base`).repeat(5),
        author: s.author,
        ...totals(pr),
        changedFiles: files.length,
      },
      files: files.map((f) => rowOf(pr, f)),
      order: orderOf(pr),
      sessions: alone
        ? []
        : s.sessions.map((x) => ({
            agent: x.agent,
            sessionId: x.sessionId,
            evidence: x.evidence ?? [],
            firstAsk: x.firstAsk,
            touchedFiles: files.filter((f) => f.links.some((l) => l.sessionId === x.sessionId)).length,
          })),
      viewer: broken ? null : { login: "sam", isAuthor: s.author === "sam" },
      writtenContext: alone && pr.job.status === "done" ? WRITTEN_CONTEXT : null,
      remoteContext: imported(pr)
        ? {
            url: commentUrl(pr),
            author: s.author,
            updatedAt: new Date(T0 - 2 * 3_600_000).toISOString(),
            files: files.length,
            sessions: s.sessions.length,
            reusedBriefs: files.filter((f) => f.brief?.origin === "imported").length,
            note: "The waiting times are the part I am least sure about.",
            flags: files
              .filter((f) => f.path.endsWith("queue.ts"))
              .map((f) => ({ path: f.path, note: "Is it safe to retry a delivery that timed out?" })),
            comments: [{ path: "src/retry.test.ts", side: "new", line: 3, body: "Only a placeholder so far." }],
          }
        : null,
      stale: offline,
      error: err ? { code: err.code, message: err.message } : null,
    }
  }

  const planHash = (p: Omit<SubmitPlan, "planHash">, body: string, event: string, headSha: string, keep: string[] = []) =>
    hashText(
      JSON.stringify([
        event === "CONTEXT" ? "COMMENT" : event,
        body.trim(),
        headSha,
        [...keep].sort(),
        p.approved,
        p.changes,
        p.stale,
        p.unseen,
        p.total,
        p.comments,
        p.sharedContext?.body,
      ]),
    )

  /** The file after the change, made up where the diff leaves it out. */
  const textOf = (f: FileData | undefined): string | null => {
    const now = diffLines(f?.diff ?? "").filter((l) => l.side === "new")
    if (!now.length) return null
    const lines = Array.from({ length: Math.max(...now.map((l) => l.line)) + 45 }, (_, i) =>
      i % 9 === 8 ? "" : `// line ${i + 1}, not part of the diff`,
    )
    for (const l of now) lines[l.line - 1] = l.text
    return `${lines.join("\n")}\n`
  }

  /** Comments not posted yet, on the lines they belong to now. */
  const unsent = (pr: PRData): SubmitPlan["comments"] =>
    pr.comments
      .filter((c) => !c.sentAt)
      .map(({ id, path, side, line, startLine, quote, body }) => {
        const lines = diffLines(pr.files.get(path)?.diff ?? "")
        const at = placeRange(lines, { side, line, startLine, quote })
        const there =
          at || side === "old"
            ? undefined
            : placeRange(fileLines(textOf(pr.files.get(path)) ?? "", lines) ?? [], { side, line, startLine, quote })
        const through = there && nearestLine(lines, { line, startLine })
        if (there && through) {
          const about = { line: there.at(-1)!.line, ...(there.length > 1 ? { startLine: there[0]!.line } : {}) }
          return {
            id,
            path,
            side,
            line: through.line,
            body: `About line ${about.line}, outside this diff:\n${pr.record.url}\n\n${body}`,
            placed: true,
            about,
          }
        }
        return {
          id,
          path,
          side,
          line: at?.at(-1)?.line ?? line,
          ...(startLine ? { startLine: at?.[0]?.line ?? startLine } : {}),
          body,
          placed: at !== undefined,
        }
      })

  const plan = (pr: PRData, summary?: string, keep?: string[]): SubmitPlan => {
    const required = [...pr.files.values()].filter((f) => !isLow(f) && !skipped(pr, f))
    const decided = required.filter((f) => f.state.verdict && !stale(f))
    const approved = decided.filter((f) => f.state.verdict!.verdict === "approved").map((f) => f.path)
    const changes = decided
      .filter((f) => f.state.verdict!.verdict === "changes")
      .map((f) => ({ path: f.path, note: f.state.verdict!.note ?? "" }))
    const self = pr.source.author === "sam"
    const open = [...pr.files.values()].filter((f) => isLow(f) && stale(f) && f.state.verdict!.verdict === "changes")
    const ready = decided.length === required.length && open.length === 0
    const event = self ? "CONTEXT" : changes.length ? "REQUEST_CHANGES" : ready ? "APPROVE" : "COMMENT"
    const text =
      summary ?? (changes.length ? `${changes.length} file(s) need changes.` : `${approved.length} of ${required.length} files approved.`)
    const comments = self ? [] : unsent(pr)
    const shown: Omit<SubmitPlan, "planHash"> = {
      sharedContext:
        noContext(pr) && pr.job.status === "done"
          ? {
              body: ["<!-- meatfirewall:inferred-context v1 -->", "## What this pull request is for", "", WRITTEN_CONTEXT.summary].join(
                "\n",
              ),
            }
          : null,
      comments,
      event,
      self,
      ready,
      decided: decided.length,
      total: required.length,
      approved,
      changes,
      stale: [...required.filter(stale), ...open].map((f) => f.path),
      summary: text,
      body: [
        text,
        ...changes.map((c) => `- \`${c.path}\`: ${c.note}`),
        ...comments.filter((c) => !c.placed).map((c) => `- \`${c.path}\`, line ${c.line}: ${c.body}`),
      ].join("\n"),
      headSha: pr.headSha,
      secrets: [],
      unseen: [...pr.files.values()].filter((f) => f.diff === null && !f.state.verdict).map((f) => f.path),
    }
    return { ...shown, planHash: planHash(shown, shown.body, shown.event, shown.headSha, keep) }
  }

  const checkHead = (pr: PRData, expected: string) => {
    if (expected !== pr.headSha)
      throw new AppError("head_moved", "New commits were pushed while you were reviewing. Refresh to see what changed.", {
        headSha: pr.headSha,
      })
  }

  const contextPreview = (pr: PRData, note?: string, keep: string[] = []): ContextPreview => {
    const files = [...pr.files.values()]
    const comments = unsent(pr)
    const secretId = "secret-1"
    const hasSecret = pr.source.id === MAIN_PR.id
    const value = keep.includes(secretId) ? "sk-example-not-a-real-key" : "[redacted]"
    const body = [
      "<!-- meatfirewall-context v1 -->",
      "## MeatFirewall review context",
      note ?? "",
      ...pr.source.sessions.map((s) => `- ${s.agent} ${s.sessionId}: ${s.firstAsk}${hasSecret ? ` (key ${value})` : ""}`),
      ...pr.comments.map((c) => `- \`${c.path}\`, line ${c.line}: ${c.body}`),
      ...files.filter((f) => f.brief && !isLow(f)).map((f) => `### ${f.path}\n${f.brief!.title}`),
    ].join("\n")
    return {
      body,
      comments,
      previewHash: hashText(body + JSON.stringify(comments)),
      chars: body.length,
      limit: BODY_LIMIT,
      dropped: files.some(large) ? ["Older edit snippets for src/chunks.ts"] : [],
      counts: {
        sessions: pr.source.sessions.length,
        prompts: pr.source.sessions.length * 3,
        briefs: files.filter((f) => f.brief && !isLow(f)).length,
        edits: files.reduce((n, f) => n + f.links.reduce((m, l) => m + l.edits, 0), 0),
        verdicts: files.filter((f) => f.state.verdict).length,
        qa: pr.messages.filter((m) => m.role === "user").length,
      },
      secrets: hasSecret ? [{ id: secretId, kind: "API key", where: "session prompt", preview: "sk-ex…key" }] : [],
      updatesExisting: pr.record.contextComment !== undefined,
    }
  }

  // ---------------------------------------------------------------- chat

  const answerFor = (f: FileData, question: string) =>
    `About \`${f.path}\`: ${f.brief?.why ?? f.why} You asked: "${question}". ` +
    (f.concerns[0] ? `The thing to check is this: ${f.concerns[0]}` : "I do not see a risk in this diff.")

  const pumpChat = (pr: PRData) => {
    if (pr.chat.running) return
    const question = pr.chat.queue.shift()
    if (!question) return
    const controller = new AbortController()
    pr.chat.running = controller
    const prId = pr.record.id
    const update = (message: ChatMessage) => emit("chat.updated", { prId, message })
    background(async () => {
      if (question.status === "queued") {
        question.status = "done"
        update(question)
      }
      const reply: ChatMessage = {
        id: `${question.id}-reply`,
        prId,
        path: question.path,
        chunkIndex: question.chunkIndex,
        role: "assistant",
        text: "",
        status: "streaming",
        model: pr.chat.models.get(question.id),
        createdAt: now(),
      }
      pr.messages.push(reply)
      update(reply)
      // Stands in for the model's move_review tool.
      const asked = pr.chat.mayMove.has(question.id) ? /\b(?:skip|next)\b.*?\bfile\b(?:.*?\band (.+))?/i.exec(question.text) : null
      if (asked) {
        await sleep(latencyMs)
        reply.text = "\u2192 Next file"
        reply.status = "done"
        pr.chat.running = undefined
        update(reply)
        emit("review.move", {
          prId,
          path: question.path,
          chunkIndex: question.chunkIndex,
          move: { action: "next_file", ...(asked[1] ? { thenAsk: asked[1] } : {}) },
        })
        return pumpChat(pr)
      }
      const started = now()
      for (const delta of `Someone asks about ${question.path}. The diff and the session that wrote it should say why it changed. `.match(
        /\S+\s*/g,
      ) ?? []) {
        await sleep(latencyMs)
        if (controller.signal.aborted) break
        reply.reasoning = (reply.reasoning ?? "") + delta
        reply.reasoningMs = Math.max(0, now() - started)
        emit("chat.reasoning", { prId, path: reply.path, messageId: reply.id, delta, reasoningMs: reply.reasoningMs })
      }
      const pieces = answerFor(getFile(pr, question.path), question.text).match(/\S+\s*/g) ?? []
      const failure = broken
        ? "The model host rejected the request (401). Check the API key."
        : offline
          ? "Can't reach the model host. Check your connection."
          : undefined
      for (const [i, delta] of pieces.entries()) {
        await sleep(latencyMs)
        if (controller.signal.aborted) break
        if (failure && i === 3) break
        reply.text += delta
        emit("chat.delta", { prId, path: reply.path, messageId: reply.id, delta })
      }
      reply.status = controller.signal.aborted ? "stopped" : failure ? "error" : "done"
      if (reply.status === "error") reply.error = failure
      pr.chat.running = undefined
      update(reply)
      pumpChat(pr)
    })
  }

  // ---------------------------------------------------------------- agents and tools

  type Agent = Output<"agents.status">["agents"][number]
  const agents = new Map<Agent["agent"], Agent>([
    [
      "claude-code",
      {
        agent: "claude-code",
        detected: true,
        installed: "legacy",
        configPath: "~/.claude/settings.json",
        lastEventAt: T0 - 3 * 3_600_000,
        error: null,
      },
    ],
    [
      "opencode",
      {
        agent: "opencode",
        detected: true,
        installed: "yes",
        configPath: "~/.config/opencode/plugin/meatfirewall.ts",
        lastEventAt: T0 - 5 * 3_600_000,
        error: broken ? "An event file could not be read and was moved to inbox/failed/." : null,
      },
    ],
    ["antigravity", { agent: "antigravity", detected: false, installed: "no", configPath: null, lastEventAt: null, error: null }],
  ])
  const setInstalled = (agent: Agent["agent"], installed: Agent["installed"]) => {
    const next: Agent = { ...agents.get(agent)!, installed, error: null }
    agents.set(agent, next)
    return { status: next }
  }

  const addedConnections = { n: 0 }
  const needsKey = (c: Connection) => c.kind !== "cli" && !/^http:\/\/(127\.0\.0\.1|localhost|192\.168\.|10\.)/.test(c.baseUrl)
  const getConnection = (id: string) => {
    const c = connections.get(id)
    if (!c) throw new AppError("not_found", "That connection no longer exists.")
    return c
  }

  // ---------------------------------------------------------------- methods

  const handlers: Handlers = {
    "core.hello": () => ({ version: "0.3.1-mock", home: "~/.local/share/meatfirewall" }),

    "prs.list": () => ({
      checking: scenario === "checking",
      theirs: scenario === "checking" ? ("asking" as const) : offline ? ("failed" as const) : ("known" as const),
      prs: [...prs.values()]
        .filter((pr) => !pr.record.closedAt)
        .map((pr) => ({
          id: pr.record.id,
          url: pr.record.url,
          owner: pr.record.owner,
          repo: pr.record.repo,
          number: pr.record.number,
          title: pr.source.title,
          author: pr.source.author,
          agent: pr.record.agent,
          sessionCount: pr.record.sessions.length,
          files: pr.files.size,
          ...totals(pr),
          createdAt: pr.record.createdAt,
          ...(pr.record.url === MERGED_PR ? { ended: true } : {}),
          decided: [...pr.files.values()].filter((f) => f.state.verdict).length,
          sentAt: pr.record.submittedReview?.at ?? null,
          role: pr.source.author === "sam" ? ("author" as const) : pr.record.number === 412 ? ("assigned" as const) : null,
          ...(pr.record.number === 412 ? { waiting: "review" as const } : {}),
        })),
    }),
    "prs.get": ({ prId }) => view(getPR(prId)),
    "prs.find": ({ query }) => {
      requireGitHub()
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
      const all = [...prs.values()]
        .filter((p) => p.record.url !== MERGED_PR)
        .map(({ record: r, source: s }): FoundPR => ({
          url: r.url,
          owner: r.owner,
          repo: r.repo,
          number: r.number,
          title: s.title,
          author: s.author,
          state: "open",
          updatedAt: new Date(r.updatedAt).toISOString(),
        }))
      const known = new Set(all.map((p) => p.url))
      const list = [...all, ...FOUND_PRS.filter((p) => !known.has(p.url))].filter((p) =>
        terms.length ? terms.every((t) => `${p.owner}/${p.repo} #${p.number} ${p.title} ${p.author}`.toLowerCase().includes(t)) : true,
      )
      return { prs: list, more: false }
    },
    "prs.add": ({ url }) => {
      const m = url.trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/)
      const mr = parseMRUrl(url)
      if (!m && !mr) throw new AppError("invalid_url", "Paste a pull request URL like https://github.com/owner/repo/pull/1.")
      const [owner, repo, number] = mr ? [mr.owner, mr.repo, mr.number] : [m![1]!, m![2]!, Number(m![3])]
      const id = mr?.id ?? `${owner}-${repo}-${number}`
      if (!prs.has(id)) {
        requireGitHub()
        const found = FOUND_PRS.find((p) => p.url.toLowerCase() === (mr?.url ?? url.trim().replace(/\/$/, "")).toLowerCase())
        const added = { ...addedPR(owner, repo, number), ...(mr ? { id, url: mr.url } : {}) }
        prs.set(id, makePR(found ? { ...added, title: found.title, author: found.author ?? added.author } : added, now()))
        emit("prs.changed", {})
      } else if (prs.get(id)!.record.closedAt) {
        delete prs.get(id)!.record.closedAt
        emit("prs.changed", {})
      }
      return { prId: id }
    },
    "prs.close": ({ prId }) => {
      const pr = getPR(prId)
      pr.chat.running?.abort()
      pr.record.closedAt = now()
      emit("prs.changed", {})
      return { ok: true }
    },
    "prs.remove": ({ prId }) => {
      getPR(prId).chat.running?.abort()
      prs.delete(prId)
      emit("prs.changed", {})
      return { ok: true }
    },
    "prs.refresh": ({ prId }) => {
      const pr = getPR(prId)
      touch(pr)
      return view(pr)
    },

    "files.diff": ({ prId, path }) => {
      const f = getFile(getPR(prId), path)
      return { diff: f.diff, diffHash: diffHashOf(f), large: large(f), chunks: chunksOf(f), progress: f.state.progress ?? null }
    },
    "search.pr": ({ prId, query }) => {
      const pr = getPR(prId)
      const all = [...pr.files.values()]
      return {
        ...searchPR(
          {
            files: all.map((f) => ({ path: f.path, diff: f.diff, chunks: chunksOf(f) })),
            briefs: all.flatMap((f) => (f.brief ? [f.brief] : [])),
            messages: pr.messages,
          },
          query,
        ),
        noDiff: false,
      }
    },
    "files.text": ({ prId, path }) => ({ text: textOf(getFile(getPR(prId), path)) }),
    "files.blame": ({ prId, path, side }) => {
      const pr = getPR(prId)
      const added = new Set(side === "new" ? addedLines(getFile(pr, path).diff ?? "") : [])
      const ranges: BlameRange[] = []
      for (let line = 1; line <= 1200; line++) {
        const c = added.has(line) ? BLAME[0]! : BLAME[1 + (Math.floor(line / 4) % (BLAME.length - 1))]!
        const last = ranges.at(-1)
        if (last?.sha === c.sha) last.end = line
        else ranges.push({ ...c, start: line, end: line })
      }
      return { ranges }
    },
    "files.sessions": ({ prId, path }) => ({ sessions: scenario === "no-context" ? [] : getFile(getPR(prId), path).links }),
    "files.focus": ({ prId, path, chunkIndex, markReviewed }) => {
      const pr = getPR(prId)
      const f = getFile(pr, path)
      pr.record.autopilotPath = path
      const total = chunksOf(f).length
      if (total === 0) return { progress: null }
      for (const i of [chunkIndex, markReviewed]) {
        if (i !== undefined && (i < 0 || i >= total)) throw new AppError("invalid_input", `Chunk ${i} does not exist.`)
      }
      const old = f.state.progress ?? { current: 0, reviewed: [], total }
      const reviewed = markReviewed === undefined ? old.reviewed : [...new Set([...old.reviewed, markReviewed])].sort((a, b) => a - b)
      f.state.progress = { current: chunkIndex ?? old.current, reviewed, total }
      if (JSON.stringify([old.current, old.reviewed]) !== JSON.stringify([f.state.progress.current, f.state.progress.reviewed])) touch(pr)
      return { progress: f.state.progress }
    },
    "files.setReviewed": ({ prId, path, reviewed }) => {
      const pr = getPR(prId)
      const f = getFile(pr, path)
      const reviewedHash = reviewed ? diffHashOf(f) : undefined
      const changed = f.state.reviewed !== reviewed || (reviewed && f.state.reviewedHash !== reviewedHash)
      f.state = { ...f.state, reviewed, reviewedHash }
      if (changed) touch(pr)
      return { ok: true }
    },

    "briefs.get": ({ prId }) => {
      const pr = getPR(prId)
      return { ...pr.job, briefs: [...pr.files.values()].flatMap((f) => (f.brief ? [f.brief] : [])), order: orderOf(pr) }
    },
    "briefs.start": ({ prId, force, model: override }) => {
      const pr = getPR(prId)
      const ref = requireModel(override)
      pr.record.reviewModel = ref
      const context = view(pr).remoteContext
      if (pr.job.status === "running") return { started: false, remoteContext: context }
      const todo = [...pr.files.values()].filter((f) => force || !f.brief || f.brief.error || f.brief.diffHash !== diffHashOf(f))
      if (!todo.length) return { started: false, remoteContext: context }
      pr.job = { status: "running", done: pr.files.size - todo.length, total: pr.files.size, error: null }
      background(() =>
        runBriefs(
          pr,
          todo.map((f) => f.path),
        ),
      )
      return { started: true, remoteContext: context }
    },
    "briefs.chunk": async ({ prId, path, chunkIndex }) => {
      const pr = getPR(prId)
      const f = getFile(pr, path)
      const total = chunksOf(f).length
      if (chunkIndex < 0 || chunkIndex >= total) throw new AppError("invalid_input", "That file has no such chunk.")
      let found = f.chunkBriefs.get(chunkIndex)
      if (!found) {
        requireModel()
        if (broken) throw new AppError("llm_auth", "The model host rejected the request (401). Check the API key.")
        if (offline) throw new AppError("network", "Can't reach the model host. Check your connection.")
        await sleep(briefMs)
        found = chunkBrief(pr, f, chunkIndex)
        f.chunkBriefs.set(chunkIndex, found)
      }
      const next = chunkIndex + 1
      if (next < total && !f.chunkBriefs.has(next) && !offline && !broken && !noModel) {
        background(async () => {
          await sleep(briefMs)
          if (f.chunkBriefs.has(next)) return
          const brief = chunkBrief(pr, f, next)
          f.chunkBriefs.set(next, brief)
          emit("brief.updated", { prId, brief })
        })
      }
      return { brief: found }
    },

    "chat.list": ({ prId, path }) => ({ messages: getPR(prId).messages.filter((m) => m.path === path) }),
    "chat.send": ({ prId, path, text, chunkIndex, model: override, mayMove }) => {
      const pr = getPR(prId)
      getFile(pr, path)
      const ref = requireModel(override ?? settings.chatModel ?? pr.record.reviewModel)
      const host = connections.get(ref.connectionId)
      if (host && !canChat(host)) throw new AppError("invalid_input", `${host.name} only writes briefs. Choose another model to chat.`)
      const message: ChatMessage = {
        id: `msg-${ticks + 1}`,
        prId,
        path,
        chunkIndex,
        role: "user",
        text,
        status: pr.chat.running || pr.chat.queue.length ? "queued" : "done",
        model: ref,
        createdAt: now(),
      }
      pr.messages.push(message)
      pr.chat.queue.push(message)
      pr.chat.models.set(message.id, ref)
      if (mayMove) pr.chat.mayMove.add(message.id)
      // Copied now: the status may change before the caller sees the answer.
      const sent = { ...message }
      pumpChat(pr)
      return { message: sent }
    },
    "chat.stop": ({ prId, path }) => {
      const { messages, chat } = getPR(prId)
      const answering = messages.find((m) => m.status === "streaming")
      if (path !== undefined && answering && answering.path !== path) {
        for (const m of chat.queue.filter((q) => q.path === path)) {
          m.status = "stopped"
          emit("chat.updated", { prId, message: { ...m } })
        }
        chat.queue = chat.queue.filter((q) => q.path !== path)
      } else chat.running?.abort()
      return { ok: true }
    },

    "verdicts.set": ({ prId, path, verdict, note, diffHash }) => {
      const pr = getPR(prId)
      const f = getFile(pr, path)
      const says = () => JSON.stringify(f.state.verdict && [f.state.verdict.verdict, f.state.verdict.note ?? "", f.state.verdict.diffHash])
      const before = says()
      if (verdict === "none") f.state = { ...f.state, verdict: undefined }
      else setVerdict(f, verdict, note, diffHash)
      if (says() !== before) touch(pr)
      return { verdict: f.state.verdict ?? null }
    },
    "comments.list": ({ prId }) => ({ comments: getPR(prId).comments }),
    "comments.imported": ({ prId }) => {
      const pr = getPR(prId)
      return { threads: pr.threads, stale: scenario === "offline", unjudged: !pr.judged && pr.threads.length > 0 }
    },
    "comments.judge": ({ prId }) => {
      const pr = getPR(prId)
      requireModel()
      pr.judged = true
      pr.threads = pr.threads.map((t) => (JUDGED[t.id] ? { ...t, irrelevant: JUDGED[t.id] } : t))
      emit("comments.changed", { prId })
      return { ok: true }
    },
    "comments.save": ({ prId, id, body, ...where }) => {
      const pr = getPR(prId)
      const old = id === undefined ? undefined : pr.comments.find((c) => c.id === id)
      if (id !== undefined && !old) throw new AppError("not_found", "That comment was deleted.")
      const at = now()
      const comment: LineComment = old
        ? { ...old, body: body.trim(), updatedAt: at }
        : { id: `line-${at}`, prId, ...where, body: body.trim(), createdAt: at, updatedAt: at }
      pr.comments = old ? pr.comments.map((c) => (c.id === id ? comment : c)) : [...pr.comments, comment]
      emit("comments.changed", { prId })
      return { comment }
    },
    "comments.delete": ({ prId, id }) => {
      const pr = getPR(prId)
      pr.comments = pr.comments.filter((c) => c.id !== id)
      emit("comments.changed", { prId })
      return { ok: true }
    },
    "submit.plan": ({ prId, summary, keepSecrets }) => plan(getPR(prId), summary, keepSecrets),
    "submit.review": ({ prId, event, body, keepSecrets, expectedHeadSha, planHash: shown }) => {
      const pr = getPR(prId)
      requireGitHub()
      checkHead(pr, expectedHeadSha)
      if (pr.source.author === "sam" && event !== "COMMENT")
        throw new AppError("github", "GitHub does not let you approve or request changes on your own pull request.")
      const key = JSON.stringify([event, expectedHeadSha, body.trim()])
      if (pr.lastReview === key)
        throw new AppError("conflict", "You already posted exactly this review on this commit. Change the summary to post another one.")
      // The summary a plan was made with is part of the body, so the body is compared as sent.
      if (planHash(plan(pr), body, event, expectedHeadSha, keepSecrets) !== shown) {
        throw new AppError("conflict", "This is no longer what you were shown. Nothing was published; look at the review again.")
      }
      pr.lastReview = key
      if (pr.comments.length) {
        pr.comments = pr.comments.map((c) => ({ ...c, sentAt: c.sentAt ?? now() }))
        emit("comments.changed", { prId })
      }
      pr.record.submittedReview = { event, at: now(), headSha: pr.headSha }
      touch(pr)
      emit("toast", {
        kind: "success",
        title: "Review published",
        description: `${pr.record.owner}/${pr.record.repo} #${pr.record.number}`,
      })
      return { ok: true }
    },
    "submit.contextPreview": ({ prId, note, keepSecrets }) => contextPreview(getPR(prId), note, keepSecrets),
    "submit.context": ({ prId, note, keepSecrets, expectedHeadSha, previewHash }) => {
      const pr = getPR(prId)
      requireGitHub()
      checkHead(pr, expectedHeadSha)
      const preview = contextPreview(pr, note, keepSecrets)
      if (preview.previewHash !== previewHash)
        throw new AppError("conflict", "The comment differs from the preview. Open the preview again, then publish.")
      const updated = preview.updatesExisting
      const url = commentUrl(pr, 2002)
      pr.record.contextComment = { id: 2002, url, at: now(), resolved: true }
      pr.record.submittedReview = { event: "CONTEXT", at: now(), headSha: pr.headSha }
      // They come back as conversations, as they do from GitHub.
      const posted = preview.comments.filter((c) => c.placed)
      for (const { id, path, side, line, body } of posted)
        pr.threads.push({
          id: `t-${id}`,
          path,
          side,
          line,
          resolved: false,
          outdated: false,
          comments: [{ author: pr.source.author, body, url: `${pr.record.url}#discussion_${id}`, at: new Date(now()).toISOString() }],
        })
      pr.comments = pr.comments.map((c) => (posted.some((p) => p.id === c.id) ? { ...c, sentAt: now() } : c))
      if (posted.length) emit("comments.changed", { prId })
      touch(pr)
      emit("toast", { kind: "success", title: updated ? "Context comment updated" : "Context published" })
      return { url, resolved: true, updated, chars: preview.chars, posted: posted.length }
    },

    "submit.resolveContext": ({ prId }) => {
      const pr = getPR(prId)
      requireGitHub()
      const comment = pr.record.contextComment
      if (!comment) throw new AppError("not_found", "There is no review context comment of yours on this PR")
      pr.record.contextComment = { ...comment, resolved: true }
      touch(pr)
      return { url: comment.url, resolved: true }
    },

    "peers.list": () => peerRepos(),
    "peers.import": (key) => {
      const name = peerName(key)
      const step = (looked: number) => {
        if (looked < 900) {
          peerState.set(name, { reading: looked })
          setTimeout(() => step(looked + 300), 250)
        } else {
          peerState.delete(name)
          try {
            requireGitHub()
            peers.set(name, now())
          } catch (err) {
            peerState.set(name, { failed: toAppError(err).message })
          }
        }
        emit("peers.changed", {})
      }
      step(0)
      return peerRepos()
    },
    "peers.delete": (key) => {
      peers.delete(peerName(key))
      return peerRepos()
    },
    "data.usage": () => ({
      home: "/Users/sam/.local/share/meatfirewall",
      databaseBytes: 3_145_728,
      cacheBytes: cacheCleared ? 0 : 2_097_152,
      logsBytes: 524_288,
      legacyBytes: scenario === "empty" ? 0 : 1_572_864,
      lastImport:
        scenario === "empty"
          ? null
          : {
              at: T0,
              counts: { prs: { found: 2, imported: 2, present: 0, dropped: 0 }, briefs: { found: 3, imported: 2, present: 0, dropped: 1 } },
              skipped: [{ item: "cache/acme-worker-412/prereview.json", reason: "a brief could not be read" }],
            },
    }),
    "data.clearCaches": () => {
      const freedBytes = cacheCleared ? 0 : 2_097_152
      cacheCleared = true
      emit("models.changed", {})
      emit("prs.changed", {})
      return { freedBytes }
    },

    "connections.list": () => ({ connections: [...connections.values()] }),
    "connections.save": (input) => {
      const old = input.id === undefined ? undefined : getConnection(input.id)
      const url = URL.canParse(input.baseUrl) ? new URL(input.baseUrl) : undefined
      if (input.kind !== "cli" && (!url || !["http:", "https:"].includes(url.protocol)))
        throw new AppError("invalid_input", "Enter a full address, such as https://api.example.com/v1.")
      const id = old?.id ?? `conn-${input.presetId}-${++addedConnections.n}`
      // A key only ever goes to the address it was saved for.
      const hasKey = old !== undefined && old.baseUrl === input.baseUrl && old.hasKey
      const saved: Connection = { ...input, id, hasKey, createdAt: old?.createdAt ?? now() }
      connections.set(id, saved)
      emit("models.changed", {})
      return { connection: saved }
    },
    "connections.delete": ({ id }) => {
      getConnection(id)
      connections.delete(id)
      if (settings.reviewerModel?.connectionId === id) settings.reviewerModel = null
      if (settings.chatModel?.connectionId === id) settings.chatModel = null
      emit("models.changed", {})
      return { ok: true }
    },
    "connections.test": ({ id, modelId }) => {
      const c = getConnection(id)
      const error = offline
        ? { code: "network" as const, message: "Can't reach the host. Check your connection." }
        : broken || (needsKey(c) && !c.hasKey)
          ? { code: "llm_auth" as const, message: "The host rejected the key (401)." }
          : undefined
      const result = { ok: !error, latencyMs: error ? 0 : 212, model: modelId ?? catalogue[c.presetId]?.[0]?.id, error }
      c.lastTest = { at: now(), ok: result.ok, latencyMs: result.latencyMs, message: error?.message }
      return result
    },
    "models.list": () => {
      const models: ModelInfo[] = []
      const errors: { connectionId: string; message: string }[] = []
      for (const c of connections.values()) {
        if (offline) errors.push({ connectionId: c.id, message: "Can't reach the host." })
        else if (needsKey(c) && !c.hasKey) errors.push({ connectionId: c.id, message: "No key saved." })
        else
          models.push(
            ...(catalogue[c.presetId] ?? [model("", "model-1", `${c.name} model`, null, [], null)]).map((m) => ({
              ...m,
              connectionId: c.id,
            })),
          )
      }
      return { models, errors, fetchedAt: connections.size ? T0 - 120_000 : null }
    },

    "settings.get": () => ({ settings }),
    "settings.update": ({ patch }) => {
      const parsed = settingsSchema.safeParse({ ...settings, ...patch })
      if (!parsed.success) throw new AppError("invalid_input", `Invalid setting: ${parsed.error.issues[0]?.path.join(".")}`)
      settings = parsed.data
      return { settings }
    },

    "agents.status": () => ({ agents: [...agents.values()] }),
    "agents.install": ({ agent }) => setInstalled(agent, "yes"),
    "agents.uninstall": ({ agent }) => setInstalled(agent, "no"),
    "agents.testCapture": () => {
      const received = [...agents.values()].some((a) => a.installed !== "no")
      const pr = [...prs.values()][0]
      if (received && pr) emit("capture.received", { prId: pr.record.id, title: pr.source.title, agent: pr.record.agent })
      return { received }
    },
    "tools.status": ({ recheck }) => {
      if (recheck) signedIn = true
      const signedOut = broken || !signedIn
      const tool = (
        name: "gh" | "glab" | "git" | "opencode" | "agy" | "claude" | "codex",
        path: string | null,
        version: string | null,
        detail: string | null = null,
      ) => ({ name, path, version, ok: path !== null && detail === null, detail })
      const gh =
        signedOut && ghMissing
          ? tool("gh", null, null, "Not found")
          : tool("gh", "/opt/homebrew/bin/gh", "2.83.0", signedOut ? "Signed out. Run `gh auth login`." : null)
      return {
        tools: [
          gh,
          scenario === "new"
            ? tool("glab", null, null, "Not found")
            : tool("glab", "/opt/homebrew/bin/glab", "1.102.0", signedOut ? "Signed out. Run `glab auth login`." : null),
          tool("git", "/usr/bin/git", "2.51.0"),
          tool("opencode", "/Users/sam/.opencode/bin/opencode", "1.14.2"),
          tool("agy", null, null, "Not found"),
          tool("claude", "/Users/sam/.local/bin/claude", "2.1.354"),
          tool("codex", null, null, "Not found"),
        ],
        ghLogin: signedOut ? null : "sam",
        gitlabLogins: scenario === "new" ? [] : [{ host: "gitlab.com", login: signedOut ? null : "sam" }],
      }
    },
  }

  seed()

  return {
    scenario,
    emit,
    async call<M extends Method>(method: M, input: Input<M>): Promise<Output<M>> {
      if (!Object.hasOwn(methods, method)) throw new AppError("invalid_input", `Unknown method ${method}`)
      const parsed = methods[method].input.safeParse(input)
      if (!parsed.success)
        throw new AppError(
          "invalid_input",
          `Invalid input for ${method}: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`,
        )
      if (latencyMs > 0) await sleep(latencyMs)
      const result = await (handlers[method] as (i: unknown) => unknown)(parsed.data)
      // Like a real transport: callers get a JSON copy, never the mock's own objects.
      return JSON.parse(JSON.stringify(result)) as Output<M>
    },
    on<E extends EventName>(event: E, cb: (payload: EventPayload<E>) => void) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      const entry = ((payload: EventPayload<E>) => cb(payload)) as (p: never) => void
      set.add(entry)
      return () => void set.delete(entry)
    },
    async setConnectionKey(connectionId, key) {
      // The key itself is dropped here: the mock only remembers that there is one.
      const c = getConnection(connectionId)
      c.hasKey = key !== null && key !== ""
      emit("models.changed", {})
    },
    async idle() {
      while (jobs.size) await Promise.all([...jobs])
    },
    pushCommit(prId, path) {
      const pr = getPR(prId)
      const f = getFile(pr, path ?? [...pr.files.values()].find((x) => x.diff?.includes("@@"))!.path)
      const { additions, deletions } = counts(f)
      f.diff = `${f.diff ?? ""}\n@@ -900,0 +${901 + additions - deletions},1 @@\n+// pushed while you were reviewing`
      pr.headSha = hashText(pr.headSha + f.diff).repeat(5)
      touch(pr)
    },
  }
}
