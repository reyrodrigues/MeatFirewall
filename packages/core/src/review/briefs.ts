// Briefs (plan §5.1, §5.3): file briefs in the background after the PR is opened,
// chunk briefs of large files on demand. Nothing is written for a diff that is no
// longer the PR's: every write is preceded by a freshness check, with no await
// between the final abort check and the write.
import { createHash } from "node:crypto"
import {
  AppError,
  codeHostOf,
  isLargeFile,
  toAppError,
  type Brief,
  type BriefsState,
  type DiffChunk,
  type LlmMessage,
  type ModelRef,
  type PRFile,
  type PRRecord,
} from "@meatfirewall/shared"
import type { z } from "zod"
import type { Params, Result } from "../server/dispatch.ts"
import { lowTouchReason as defaultLowTouchReason } from "../server/lowtouch.ts"
import { orderFiles } from "../server/order.ts"
import { diffOf, fileHistory, hashOf, loadHistory, loadPR, requirePR, type History, type PRData } from "./data.ts"
import { awaitSessions, callModel, isFatal, realSleep, withBackoff, type Reply } from "./llm-call.ts"
import { batch, JUDGE_SYSTEM, judgePrompt, judgeReply, readable, readVerdicts, saveVerdicts, unjudged } from "./judge.ts"
import { resolveModel, type Model } from "./models.ts"
import {
  BRIEF_SYSTEM,
  briefBudgets,
  briefPrefix,
  chunkBriefPrompt,
  fileBriefPrompt,
  overviewPrompt,
  repairRequest,
  type BriefContext,
  type Budgets,
} from "./prompts.ts"
import { overviewReply, parseReply, stepsReply } from "./reply.ts"
import { peersFor, remarksOf } from "./peers.ts"
import {
  chunkRows,
  concernRanges,
  diffScope,
  fromChunkRelative,
  normalizeSteps,
  rangesFromChunk,
  rangesToChunk,
  toChunkRelative,
} from "./steps.ts"
import { namesForSkipping, triage } from "./triage.ts"
import type { ReviewDeps } from "./types.ts"
import type { Wrap } from "./untrusted.ts"
import {
  CONTEXT_SYSTEM,
  contextPrompt,
  contextReply,
  lacksContext,
  purposes,
  ranking,
  readWritten,
  saveWritten,
  writtenKey,
} from "./written.ts"

const MAX_ROUNDS = 3
const MAX_OUTPUT_UNKNOWN = 128_000
/** How much of the first attempt's size the retry after "too long" gets. */
const SMALLER = 0.5
/** The prompt shrinks by more than the reply: the instructions in it stay as long as they are. */
const SMALLER_PROMPT = 0.4
/** The last attempt when the host states no window: assume a small one. */
const SMALL_WINDOW = 8_192
const SMALL_REPLY = 2_000
/** Recorded on a brief, so that it is not asked for again on every open. */
const TOO_LARGE = "This file is too large for the model's context. Use a model with a larger context, or run the pre-review again."

/** `redo`: there is a good brief already, written before the authoring history was known. */
interface Item {
  file: PRFile
  diff: string
  hash: string
  redo?: boolean
}

interface Run {
  prId: string
  controller: AbortController
  force: boolean
  override?: Params<"briefs.start">["model"]
  headSha?: string
  done: number
  total: number
  /** A result was dropped because the diff changed under it. */
  stale: boolean
  fatal?: AppError
  /** The key of the context this run wrote, so a forced run writes it only once. */
  wroteContext?: string
  /** `path\0hash` of briefs written by this run, so a forced run redoes each only once. */
  written: Set<string>
  finished: Promise<void>
}

interface ChunkJob {
  prId: string
  controller: AbortController
  promise: Promise<Brief>
}

type State = Pick<BriefsState, "status" | "done" | "total" | "error">

const isCurrent = (b: Brief | undefined, hash: string): b is Brief => Boolean(b && !b.error && !b.lowTouch && b.diffHash === hash)

export function createBriefs(deps: ReviewDeps, wrap: Wrap) {
  const runs = new Map<string, Run>()
  const states = new Map<string, State>()
  const chunkJobs = new Map<string, ChunkJob>()
  const forcedAt = new Map<string, number>()
  /** Pull requests whose context could not be written, and from what. */
  const noContextFor = new Map<string, string>()
  const judging = new Map<string, { controller: AbortController; promise: Promise<void> }>()
  const background = new Set<Promise<unknown>>()
  const sleep = deps.sleep ?? realSleep
  const idleMs = deps.idleTimeoutMs ?? 300_000
  let closed = false

  // ------------------------------------------------------------ one JSON answer

  /** `context` is third-party text every file repeats; `seen` says how much of the diff the prompt shows. */
  interface Question {
    system?: string
    context: string
    prompt: string
    shown?: number[]
    seen?: { shown: number; total: number }
  }

  /** Sized for the model's window, and asked once more, smaller, when the host says it is too long. */
  async function askJSON<S extends z.ZodType>(
    model: Model,
    build: (budgets: Budgets) => Question,
    schema: S,
    signal: AbortSignal,
  ): Promise<{ data: z.output<S>; question: Question }> {
    const window = model.info?.contextWindow
    // Room for the reply, within a small window too.
    const ceiling = Math.min(model.info?.maxOutput ?? MAX_OUTPUT_UNKNOWN, window ? Math.max(1024, Math.floor(window / 2)) : Infinity)
    const wanted = Math.min(
      deps.store.getSettings().prereview.maxBriefTokens,
      ceiling,
      window ? Math.max(1024, Math.floor(window / 4)) : Infinity,
    )
    const attempts = [1, SMALLER].map((scale) => ({
      maxTokens: Math.max(Math.min(1024, wanted), Math.floor(wanted * scale)),
      budgets: briefBudgets(window, wanted, scale < 1 ? SMALLER_PROMPT : scale),
    }))
    if (!window) {
      const small = Math.min(SMALL_REPLY, wanted)
      attempts.push({ maxTokens: small, budgets: briefBudgets(SMALL_WINDOW, small) })
    }
    for (const { maxTokens, budgets } of attempts) {
      const question = build(budgets)
      try {
        return { data: await askOnce(model, question, schema, maxTokens, ceiling, signal), question }
      } catch (err) {
        if (toAppError(err).code !== "llm_context_too_long") throw err
      }
    }
    throw new AppError("llm_context_too_long", TOO_LARGE)
  }

  /** One request with the truncation retry and one repair of unusable JSON. */
  async function askOnce<S extends z.ZodType>(
    model: Model,
    question: Question,
    schema: S,
    startTokens: number,
    ceiling: number,
    signal: AbortSignal,
  ): Promise<z.output<S>> {
    const connectionId = model.ref.connectionId
    // Only our own instructions. What others wrote goes in the user message.
    const system = [{ text: question.system ?? BRIEF_SYSTEM, cache: true }]
    let maxTokens = startTokens
    let doubled = false

    const ask = async (messages: LlmMessage[]): Promise<Reply> => {
      for (;;) {
        let truncated: AppError | undefined
        try {
          const reply = await withBackoff(
            () =>
              deps.llm.limit(
                connectionId,
                () =>
                  callModel(
                    model.client,
                    { modelId: model.ref.modelId, effort: model.ref.effort, system, messages, maxTokens },
                    { signal, idleMs, quietMs: deps.quietTimeoutMs },
                  ),
                signal,
              ),
            signal,
            sleep,
          )
          if (reply.stop === "refusal") throw new AppError("llm_refused", "The model declined to brief this file.")
          if (reply.stop !== "max_tokens") return reply
          truncated = new AppError("llm_truncated", "The model ran out of output tokens before finishing the brief.")
        } catch (err) {
          const e = toAppError(err)
          if (e.code !== "llm_truncated") throw e
          truncated = e
        }
        if (doubled || maxTokens >= ceiling) throw truncated
        doubled = true
        maxTokens = Math.min(maxTokens * 2, ceiling)
      }
    }

    const user: LlmMessage = {
      role: "user",
      content: [
        { type: "text", text: question.context, cache: true },
        { type: "text", text: question.prompt },
      ],
    }
    const first = await ask([user])
    const parsed = parseReply(first.text, schema)
    if (parsed.ok) return parsed.data
    const repair = repairRequest(parsed.problem)
    const second = await ask(
      first.text.trim() && first.calls.length === 0
        ? [user, first.assistant, { role: "user", content: [{ type: "text", text: repair }] }]
        : [{ role: "user", content: [...user.content, { type: "text", text: repair }] }],
    )
    const again = parseReply(second.text, schema)
    if (again.ok) return again.data
    throw new AppError("internal", `The model did not return a usable brief (${again.problem.slice(0, 300)}).`)
  }

  // ------------------------------------------------------------ brief shapes

  const empty = (path: string, diffHash: string): Brief => ({
    v: 2,
    path,
    lowTouch: false,
    severity: 3,
    title: "",
    what: "",
    why: "",
    intent: "unexplained",
    concerns: [],
    steps: [],
    sessions: [],
    diffHash,
    origin: "local",
    createdAt: deps.clock.now(),
  })

  const lowTouchReason = (file: PRFile, diff: string | undefined): string | undefined =>
    (deps.lowTouchReason ?? defaultLowTouchReason)(file, diff, deps.store.getSettings().lowTouchPatterns)

  /** The PR may be deleted by another process between the check and the write. */
  function putBrief(prId: string, brief: Brief, chunkKey?: string): boolean {
    try {
      deps.store.putBrief(prId, brief, chunkKey)
      return true
    } catch (err) {
      if (toAppError(err).code === "not_found") return false
      throw err
    }
  }

  const lowTouchBrief = (path: string, hash: string, reason: string): Brief => ({
    ...empty(path, hash),
    lowTouch: true,
    lowTouchReason: reason,
    severity: 0,
    title: reason,
    what: reason,
    intent: "matches",
  })

  /** Changed lines the host gave no diff for: nothing to send a model, but a person must still look. */
  const unseenBrief = (file: PRFile, hash: string, host: string): Brief => ({
    ...empty(file.path, hash),
    title: "No diff available for this change",
    what: `${host} returned no text diff for this file (+${file.additions}/-${file.deletions}).`,
    concerns: [`The reviewer model has not seen this change. Read it on ${host} or in your checkout.`],
  })

  function failedBrief(item: Item, model: Model, error: AppError): Brief {
    return {
      ...empty(item.file.path, item.hash),
      title: "The brief for this file failed",
      steps: isLargeFile(item.file) ? [] : normalizeSteps([], diffScope(item.diff)),
      model: model.ref.modelId,
      error: error.message.slice(0, 400),
    }
  }

  function citedSessions(cited: string[], history: History, path: string): string[] {
    const known = [...new Set([...history.sessionIds, ...(history.links[path] ?? []).map((l) => l.sessionId)])]
    // A third-party reviewer has no local sessions to check the ids against.
    const found = known.length
      ? cited.flatMap((c) => (c.length >= 6 ? known.filter((k) => k.startsWith(c)) : []))
      : cited.filter((c) => /^[\w-]{4,80}$/.test(c))
    return [...new Set(found)].slice(0, 8)
  }

  /** The author's brief for exactly this diff; walkthrough rows are rebuilt from the diff so the author cannot steer autopilot. */
  function importedBrief(prId: string, item: Item): Brief | undefined {
    const found = deps.remoteContext.brief(prId, item.file.path, item.hash)
    if (!found || found.error || found.lowTouch) return undefined
    return {
      ...found,
      path: item.file.path,
      chunkIndex: undefined,
      diffHash: item.hash,
      origin: "imported",
      steps: isLargeFile(item.file) ? [] : normalizeSteps([], diffScope(item.diff)),
    }
  }

  const context = (
    pr: PRRecord,
    data: PRData,
    file: PRFile,
    history: History,
    chunk?: { label: string; lines: string[] },
  ): BriefContext => ({
    wrap,
    pr,
    data,
    file,
    asks: history.asks,
    origin: history.origin,
    commits: history.commits,
    history: fileHistory(deps, pr.id, history, file.path, chunk),
  })

  /** Told to the reader, who would otherwise take the whole diff as reviewed. */
  const partly = (concerns: string[], shown: number[], total: number): string[] =>
    shown.length < total ? [...concerns, `The model saw only the first ${shown.length} of ${total} lines of this diff.`] : concerns

  async function generate(pr: PRRecord, data: PRData, item: Item, history: History, model: Model, signal: AbortSignal): Promise<Brief> {
    const c = context(pr, data, item.file, history)
    const done = (r: z.output<typeof overviewReply> | z.output<typeof stepsReply>): Brief => ({
      ...empty(item.file.path, item.hash),
      severity: r.severity,
      title: r.title,
      what: r.what,
      why: r.why,
      intent: r.intent,
      concerns: r.concerns.map((c) => c.text),
      sessions: citedSessions(r.sessions, history, item.file.path),
      model: model.ref.modelId,
    })
    if (isLargeFile(item.file)) {
      const { chunks } = deps.diff.chunkDiff(item.diff)
      const { data: r, question } = await askJSON(
        model,
        (b) => ({ context: briefPrefix(c, b), ...overviewPrompt(c, item.diff, chunks, b) }),
        overviewReply,
        signal,
      )
      const brief = done(r)
      const { shown, total } = question.seen!
      const concerns =
        shown < total ? [...brief.concerns, `The model saw only ${shown} of ${total} changed lines of this diff.`] : brief.concerns
      return { ...brief, concerns, chunkTitles: chunks.map((chunk, i) => r.chunkTitles[i] || chunk.header) }
    }
    const scope = diffScope(item.diff)
    const rows = [...scope.rows]
    c.peers = peersFor(
      deps.store,
      pr,
      item.file.path,
      scope.changed.map((i) => scope.lines[i]!),
      data.details?.author,
    )
    const { data: r, question } = await askJSON(
      model,
      (b) => ({ context: briefPrefix(c, b), ...fileBriefPrompt(c, item.diff, rows, b) }),
      stepsReply,
      signal,
    )
    const shown = question.shown!
    const brief = done(r)
    const saw = new Set(shown)
    return {
      ...brief,
      concerns: partly(brief.concerns, shown, rows.length),
      concernRows: r.concerns.map((c) => concernRanges(c.rows, scope, saw)),
      ...remarksOf(r.remarks, c.peers, (said) => concernRanges(said, scope, saw)),
      steps: normalizeSteps(r.steps, scope, saw),
    }
  }

  // ------------------------------------------------------------ authoring history

  const discovered = (prId: string, signal: AbortSignal) => awaitSessions(deps, prId, signal)

  // A brief written while the PR had no sessions is remembered as such, by the hash it was
  // written for, so that it can be written again, once, when the first session is known.
  const blindKind = (path: string, chunkKey?: string) => `brief-nohistory:${path}${chunkKey ? `\0${chunkKey}` : ""}`
  const wasBlind = (prId: string, path: string, hash: string, chunkKey?: string): boolean =>
    deps.store.getCache<{ hash?: string }>(prId, blindKind(path, chunkKey))?.data?.hash === hash
  const forgetBlind = (prId: string, path: string, chunkKey?: string) => deps.store.putCache(prId, blindKind(path, chunkKey), {})

  /** Written when the author had uploaded nothing either: theirs replaces it once it is there. */
  const hadNoContext = (prId: string, path: string, hash: string): boolean => {
    const noted = deps.store.getCache<{ hash?: string; alone?: boolean }>(prId, blindKind(path))?.data
    return noted?.hash === hash && noted.alone === true
  }

  function noteHistory(pr: PRRecord, brief: Brief, chunkKey?: string): void {
    if (pr.sessions.length === 0 && !brief.error)
      deps.store.putCache(pr.id, blindKind(brief.path, chunkKey), { hash: brief.diffHash, alone: lacksContext(deps.store, pr) })
    else if (wasBlind(pr.id, brief.path, brief.diffHash, chunkKey)) forgetBlind(pr.id, brief.path, chunkKey)
  }

  // ------------------------------------------------------------ files that cannot fit

  const tooLargeKind = (path: string, chunkKey?: string) => `brief-toolarge:${path}${chunkKey ? `\0${chunkKey}` : ""}`

  /** What the verdict "too large" depended on, besides the diff. */
  function askedOf(ref: ModelRef | null | undefined): string {
    if (!ref) return ""
    let address: string | undefined
    try {
      address = deps.llm.client(ref.connectionId).connection.baseUrl
    } catch {
      // No such connection: the request itself will say so.
    }
    const window = deps.store.getModels(ref.connectionId)?.models.find((m) => m.id === ref.modelId)?.contextWindow ?? null
    return JSON.stringify([ref.connectionId, address, ref.modelId, window, deps.store.getSettings().prereview.maxBriefTokens])
  }

  function noteTooLarge(prId: string, brief: Brief, ref: ModelRef, chunkKey?: string): void {
    if (brief.error === TOO_LARGE)
      deps.store.putCache(prId, tooLargeKind(brief.path, chunkKey), { hash: brief.diffHash, asked: askedOf(ref) })
  }

  /** Whether the same request was already found not to fit. */
  function tooLarge(prId: string, brief: Brief | undefined, hash: string, ref: ModelRef | null | undefined, chunkKey?: string): boolean {
    if (brief?.error !== TOO_LARGE || brief.diffHash !== hash) return false
    const noted = deps.store.getCache<{ hash?: string; asked?: string }>(prId, tooLargeKind(brief.path, chunkKey))?.data
    return noted?.hash === hash && noted.asked === askedOf(ref)
  }

  // ------------------------------------------------------------ the background run

  const emitProgress = (prId: string, s: State) =>
    deps.events.emit("briefs.progress", { prId, status: s.status, done: s.done, total: s.total })
  const running = (run: Run): State => ({ status: "running", done: run.done, total: run.total, error: null })
  const live = (run: Run) => !run.controller.signal.aborted && deps.store.getPR(run.prId) !== undefined

  /** Writes what needs no model and returns the rest. */
  async function plan(run: Run): Promise<{ pr: PRRecord; data: PRData; queue: Item[]; blind: Item[] }> {
    const pr = requirePR(deps, run.prId)
    const data = await loadPR(deps, pr)
    const queue: Item[] = []
    /** Current briefs written without any authoring session. */
    const blind: Item[] = []
    if (!live(run)) return { pr, data, queue, blind }
    const ref = run.override ?? pr.reviewModel ?? deps.store.getSettings().reviewerModel
    run.headSha = data.details?.headSha
    deps.store.deleteBriefsExcept(
      pr.id,
      data.files.map((f) => f.path),
    )
    const storedByPath = new Map(deps.store.listBriefs(pr.id).map((b) => [b.path, b]))
    run.total = data.files.length
    run.done = 0
    for (const file of data.files) {
      const diff = diffOf(deps, data, file)
      const hash = deps.diff.diffHash(file, diff)
      const stored = storedByPath.get(file.path)
      const item: Item = { file, diff: diff ?? "", hash }
      const reason = lowTouchReason(file, diff)
      let fresh: Brief | undefined
      if (reason) {
        if (!(stored?.lowTouch && stored.diffHash === hash && stored.lowTouchReason === reason))
          fresh = lowTouchBrief(file.path, hash, reason)
      } else if (!run.force && tooLarge(pr.id, stored, hash, ref)) {
        // Nothing has changed that would make it fit.
      } else if (!(isCurrent(stored, hash) && (!run.force || run.written.has(`${file.path}\0${hash}`)))) {
        fresh = diff
          ? run.force
            ? undefined
            : importedBrief(pr.id, item)
          : file.status === "removed"
            ? undefined
            : unseenBrief(file, hash, codeHostOf(pr.url).name)
        if (!fresh) {
          queue.push(item)
          continue
        }
      }
      if (!fresh && !run.force && isCurrent(stored, hash) && hadNoContext(pr.id, file.path, hash)) {
        fresh = importedBrief(pr.id, item)
        if (fresh) forgetBlind(pr.id, file.path)
      }
      if (!fresh && isCurrent(stored, hash) && wasBlind(pr.id, file.path, hash)) blind.push({ ...item, redo: true })
      if (fresh) {
        if (putBrief(pr.id, fresh)) deps.events.emit("brief.updated", { prId: pr.id, brief: fresh })
      }
      run.done++
    }
    emitProgress(pr.id, running(run))
    // Small files first, so there is something to review quickly.
    queue.sort(smallestFirst)
    return { pr, data, queue, blind }
  }

  const smallestFirst = (a: Item, b: Item) => a.file.additions + a.file.deletions - (b.file.additions + b.file.deletions)

  /** Whether the file still has the diff the brief was written for. */
  async function stillCurrent(pr: PRRecord, planned: PRData, item: Item): Promise<boolean> {
    const fresh = await loadPR(deps, pr, { tolerateDiffs: true }).catch(() => undefined)
    if (!fresh) return true
    const file = fresh.files.find((f) => f.path === item.file.path)
    if (!file) return false
    // Comparing the head first avoids calling a failed diff download a change.
    const same =
      fresh.details?.headSha === planned.details?.headSha &&
      file.patch === item.file.patch &&
      file.sha === item.file.sha &&
      file.status === item.file.status &&
      file.additions === item.file.additions &&
      file.deletions === item.file.deletions
    return same || hashOf(deps, fresh, file) === item.hash
  }

  /** What a pull request that came without context is for. Returns true only when new context was written. */
  async function writeContext(run: Run, pr: PRRecord, data: PRData, model: Model, existingHistory?: History): Promise<boolean> {
    if (!data.details || !lacksContext(deps.store, pr)) return false
    const key = writtenKey(data)
    if (!run.force && noContextFor.get(pr.id) === key) return false
    const known = readWritten(deps.store, pr.id)
    // Without an order it was written before files were ranked.
    if (run.force ? run.wroteContext === key : known?.key === key && known.context.order) return false
    // Sessions may be found under another name than the record's.
    const history = existingHistory ?? (await loadHistory(deps, pr, data.files, data.details))
    if (history.origin === "recorded") return false
    const signal = run.controller.signal
    try {
      const commits =
        history.commits ??
        (await Promise.resolve()
          .then(() => deps.github.commits(pr))
          .catch(() => []))
      const shown = data.files.flatMap((file) => {
        const diff = diffOf(deps, data, file)
        return diff && lowTouchReason(file, diff) === undefined ? [{ file, diff }] : []
      })
      const { data: r } = await askJSON(
        model,
        (b) => ({ system: CONTEXT_SYSTEM, ...contextPrompt(wrap, { pr, data, commits, shown }, b) }),
        contextReply,
        signal,
      )
      if (!live(run)) return false
      saveWritten(deps.store, pr.id, key, {
        ...r,
        files: purposes(r.files, data.files),
        ...ranking(r, data.files),
        commits: commits.length,
        model: model.ref.modelId,
        createdAt: deps.clock.now(),
      })
      run.wroteContext = key
      deps.events.emit("pr.updated", { prId: pr.id })
      return true
    } catch (err) {
      if (signal.aborted) return false
      const error = toAppError(err)
      if (isFatal(error)) {
        run.fatal = error
        run.controller.abort()
        return false
      }
      // Not paid for again on every open.
      noContextFor.set(pr.id, key)
      run.wroteContext = key
      deps.logger.warn("context not written", { prId: pr.id, code: error.code })
      return false
    }
  }

  async function briefOne(run: Run, pr: PRRecord, data: PRData, item: Item, history: History, model: Model): Promise<void> {
    let brief: Brief
    try {
      brief = await generate(pr, data, item, history, model, run.controller.signal)
    } catch (err) {
      if (run.controller.signal.aborted) return
      const error = toAppError(err)
      if (isFatal(error)) {
        run.fatal = error
        run.controller.abort()
        return
      }
      deps.logger.warn("brief failed", { prId: pr.id, code: error.code })
      if (item.redo) {
        // The brief that is there is better than an error. It was tried: not again.
        if (!live(run)) return
        forgetBlind(pr.id, item.file.path)
        run.done++
        emitProgress(pr.id, running(run))
        return
      }
      brief = failedBrief(item, model, error)
    }
    const current = await stillCurrent(pr, data, item)
    if (!live(run)) return
    if (!current) {
      run.stale = true
      return
    }
    if (!putBrief(pr.id, brief)) return
    noteHistory(pr, brief)
    noteTooLarge(pr.id, brief, model.ref)
    run.written.add(`${item.file.path}\0${item.hash}`)
    run.done++
    deps.events.emit("brief.updated", { prId: pr.id, brief })
    // The brief settles whether the file can be left out, so the list is read again.
    if (namesForSkipping(readWritten(deps.store, pr.id)?.context, item.file.path)) deps.events.emit("pr.updated", { prId: pr.id })
    emitProgress(pr.id, running(run))
  }

  async function pass(run: Run, planned: () => void): Promise<void> {
    const { pr, data, queue, blind } = await plan(run)
    if (queue.length + blind.length === 0 || !live(run)) return planned()
    // Now, so that "no model" is the answer to the request itself.
    let model = queue.length ? resolveModel(deps, pr, run.override) : undefined
    planned()
    await discovered(pr.id, run.controller.signal)
    if (!live(run)) return
    const record = requirePR(deps, pr.id)
    // The first session is here: every brief that had to do without it, not only of files it edited,
    // since what the person asked for goes into every prompt.
    if (blind.length && record.sessions.length) {
      run.done -= blind.length
      queue.push(...blind)
      queue.sort(smallestFirst)
      emitProgress(pr.id, running(run))
    }
    if (!live(run)) return
    if (queue.length === 0) {
      // Briefed before, but perhaps never told what it is for. Nobody asked, so no model is no error.
      let any: Model | undefined
      try {
        any = resolveModel(deps, record, run.override)
      } catch {
        return
      }
      await writeContext(run, record, data, any)
      return
    }
    model ??= resolveModel(deps, record, run.override)
    const chosen = model
    let history = await loadHistory(deps, record, data.files, data.details)
    // Reading the whole pull request can take minutes. The briefs have the commit messages already,
    // so they do not wait; those that start later also get what was worked out.
    const context = writeContext(run, record, data, chosen, history).then(async (wrote) => {
      if (wrote && live(run)) history = await loadHistory(deps, record, data.files, data.details)
    })
    const parallel = Math.max(1, Math.min(deps.store.getSettings().prereview.concurrency, chosen.client.connection.maxParallel ?? 8))
    let next = 0
    await Promise.all([
      context,
      ...Array.from({ length: Math.min(parallel, queue.length) }, async () => {
        while (next < queue.length && live(run)) await briefOne(run, record, data, queue[next++]!, history, chosen)
      }),
    ])
  }

  async function execute(
    run: Run,
    previous: Promise<void> | undefined,
    planned: () => void,
    plannedFailed: (e: AppError) => void,
  ): Promise<void> {
    let isPlanned = false
    const ready = () => {
      isPlanned = true
      planned()
    }
    let failure: AppError | undefined
    try {
      await previous
      for (let round = 0; round < MAX_ROUNDS; round++) {
        run.stale = false
        if (!live(run)) break
        await pass(run, ready)
        if (!live(run)) break
        if (!run.stale) {
          const head = await deps.github.details(requirePR(deps, run.prId)).then(
            (r) => r.data.headSha,
            () => undefined,
          )
          if (!head || !run.headSha || head === run.headSha) break
        }
      }
    } catch (err) {
      if (!run.controller.signal.aborted) failure = toAppError(err)
    } finally {
      failure ??= run.fatal
      // A superseded or cancelled run says nothing more.
      if (runs.get(run.prId) === run) {
        runs.delete(run.prId)
        if (failure || live(run)) {
          const state: State = { status: failure ? "error" : "done", done: run.done, total: run.total, error: failure?.message ?? null }
          states.set(run.prId, state)
          emitProgress(run.prId, state)
          if (failure && isPlanned) deps.events.emit("toast", { kind: "error", title: "Briefing stopped", description: failure.message })
        }
      }
      if (!isPlanned) {
        if (failure) plannedFailed(failure)
        else planned()
      }
    }
  }

  /** Matches what prs.get reports: a brief is reusable when the author's diff hash is the current one. */
  async function remoteInfo(pr: PRRecord): Promise<Result<"briefs.start">["remoteContext"]> {
    const row = deps.store.getRemoteContext(pr.id)
    if (!row) return null
    const context = (row.context ?? {}) as { files?: unknown; sessions?: unknown }
    const data = await loadPR(deps, pr).catch(() => undefined)
    return {
      url: row.url,
      author: row.author,
      updatedAt: row.updatedAt,
      files: context.files && typeof context.files === "object" ? Object.keys(context.files).length : 0,
      sessions: Array.isArray(context.sessions) ? context.sessions.length : 0,
      reusedBriefs: data?.files.filter((f) => deps.remoteContext.brief(pr.id, f.path, hashOf(deps, data, f))).length ?? 0,
    }
  }

  function abortChunks(prId: string): void {
    for (const [key, job] of chunkJobs) {
      if (job.prId !== prId) continue
      job.controller.abort()
      chunkJobs.delete(key)
    }
  }

  async function start(input: Params<"briefs.start">): Promise<Result<"briefs.start">> {
    if (closed) throw new AppError("aborted", "MeatFirewall is shutting down.")
    const pr = requirePR(deps, input.prId)
    const existing = runs.get(pr.id)
    if (existing && !input.force) {
      const head = await deps.github.details(pr).then(
        (r) => r.data.headSha,
        () => undefined,
      )
      // Someone else started or finished a run while we looked: decide again.
      if (runs.get(pr.id) !== existing) return start(input)
      if (!head || !existing.headSha || head === existing.headSha) return { started: false, remoteContext: await remoteInfo(pr) }
    }
    if (input.model) deps.store.updatePR(pr.id, (p) => ({ ...p, reviewModel: input.model }))

    // No await from reading `existing` to here: two starts cannot both run.
    existing?.controller.abort()
    const force = Boolean(input.force)
    if (force) {
      forcedAt.set(pr.id, deps.clock.now())
      abortChunks(pr.id)
    }
    const run: Run = {
      prId: pr.id,
      controller: new AbortController(),
      force,
      override: input.model,
      done: 0,
      total: 0,
      stale: false,
      written: new Set(),
      finished: Promise.resolve(),
    }
    runs.set(pr.id, run)
    states.delete(pr.id)
    await new Promise<void>((planned, failed) => {
      run.finished = execute(run, existing?.finished, planned, failed)
    })
    return { started: true, remoteContext: await remoteInfo(pr) }
  }

  async function get(prId: string): Promise<Result<"briefs.get">> {
    const pr = requirePR(deps, prId)
    const data = await loadPR(deps, pr).catch(() => undefined)
    let briefs = deps.store.listBriefs(prId)
    const fileInfo = data?.files.map((f) => {
      const diff = diffOf(deps, data, f)
      return { file: f, diff, hash: deps.diff.diffHash(f, diff) }
    })
    if (fileInfo) {
      const hashes = new Map(fileInfo.map((f) => [f.file.path, f.hash]))
      briefs = briefs.filter((b) => hashes.get(b.path) === b.diffHash)
    }
    const ranked = triage(deps.store, pr, data?.details)
    const order = fileInfo
      ? orderFiles(
          fileInfo.map(({ file: f, diff, hash }) => ({
            path: f.path,
            additions: f.additions,
            deletions: f.deletions,
            diffHash: hash,
            lowTouch: (lowTouchReason(f, diff) ?? ranked.skipReason(f, diff, hash)) !== undefined,
          })),
          briefs,
          ranked.order,
        )
      : [...briefs].sort((a, b) => (a.lowTouch ? 100 : a.severity) - (b.lowTouch ? 100 : b.severity)).map((b) => b.path)
    const total = data ? data.files.length : briefs.length
    const run = runs.get(prId)
    const state: State = run
      ? running(run)
      : states.get(prId)?.status === "error"
        ? states.get(prId)!
        : { status: total > 0 && briefs.length >= total ? "done" : "idle", done: briefs.length, total, error: null }
    return { ...state, briefs, order }
  }

  // ------------------------------------------------------------ chunk briefs

  interface Located {
    pr: PRRecord
    data: PRData
    file: PRFile
    diff: string
    preambleEnd: number
    chunks: DiffChunk[]
  }

  async function locate(prId: string, path: string): Promise<Located> {
    const pr = requirePR(deps, prId)
    const data = await loadPR(deps, pr)
    const file = data.files.find((f) => f.path === path)
    if (!file) throw new AppError("not_found", "That file is not part of the pull request.")
    const diff = diffOf(deps, data, file) ?? ""
    const chunked = isLargeFile(file) && diff ? deps.diff.chunkDiff(diff) : { preambleEnd: 0, chunks: [] }
    return { pr, data, file, diff, preambleEnd: chunked.preambleEnd, chunks: chunked.chunks }
  }

  function chunkKey(file: PRFile, diff: string, chunk: DiffChunk): string {
    const lines = diff.split("\n")
    const content = chunkRows(diff, chunk)
      .map((i) => lines[i])
      .join("\n")
    return createHash("sha1").update(`${file.path}|${file.status}|${content}`).digest("hex").slice(0, 16)
  }

  /** A stored chunk brief placed at the chunk's current position. */
  const present = (brief: Brief, diff: string, chunk: DiffChunk): Brief => {
    const placed = chunkRows(diff, chunk)
    return {
      ...brief,
      chunkIndex: chunk.index,
      steps: fromChunkRelative(brief.steps, placed),
      concernRows: brief.concernRows?.map((r) => rangesFromChunk(r, placed)),
      remarks: brief.remarks?.map((r) => ({ ...r, rows: rangesFromChunk(r.rows, placed) })),
    }
  }

  /** Where the chunk with this content is now; `index` wins when two chunks are the same. */
  const findChunk = (at: Located, key: string, index: number): DiffChunk | undefined => {
    const same = (c: DiffChunk | undefined) => c !== undefined && chunkKey(at.file, at.diff, c) === key
    return same(at.chunks[index]) ? at.chunks[index] : at.chunks.find(same)
  }

  async function generateChunk(at: Located, chunk: DiffChunk, key: string, signal: AbortSignal): Promise<Brief> {
    const { pr, data, file, diff } = at
    const model = resolveModel(deps, pr)
    const history = await loadHistory(deps, pr, data.files, data.details)
    const label = `chunk ${chunk.index + 1}/${at.chunks.length}`
    const c = context(pr, data, file, history, { label, lines: deps.diff.changedLines(deps.diff.chunkText(diff, at.preambleEnd, chunk)) })
    const scope = diffScope(diff, chunk)
    const rows = [...scope.rows]
    c.peers = peersFor(
      deps.store,
      pr,
      file.path,
      scope.changed.map((i) => scope.lines[i]!),
      data.details?.author,
    )
    const save = (brief: Brief) => {
      if (signal.aborted || !deps.store.getPR(pr.id)) throw new AppError("aborted", "Stopped")
      if (!putBrief(pr.id, brief, key)) throw new AppError("aborted", "Stopped")
    }
    let answer
    try {
      answer = await askJSON(
        model,
        (b) => ({ context: briefPrefix(c, b), ...chunkBriefPrompt(c, diff, rows, label, deps.store.getBrief(pr.id, file.path), b) }),
        stepsReply,
        signal,
      )
    } catch (err) {
      // Kept, unless a good one is there, so that focusing the chunk does not pay again.
      if (toAppError(err).message === TOO_LARGE && !isCurrent(deps.store.getBrief(pr.id, file.path, key), key)) {
        const failed = {
          ...empty(file.path, key),
          chunkIndex: chunk.index,
          title: "The brief for this chunk failed",
          model: model.ref.modelId,
          error: TOO_LARGE,
        }
        save(failed)
        noteTooLarge(pr.id, failed, model.ref, key)
      }
      throw err
    }
    const { data: r, question } = answer
    const shown = question.shown!
    const saw = new Set(shown)
    const placed = chunkRows(diff, chunk)
    const brief: Brief = {
      ...empty(file.path, key),
      chunkIndex: chunk.index,
      severity: r.severity,
      title: r.title,
      what: r.what,
      why: r.why,
      intent: r.intent,
      concerns: partly(
        r.concerns.map((c) => c.text),
        shown,
        rows.length,
      ),
      concernRows: r.concerns.map((c) => rangesToChunk(concernRanges(c.rows, scope, saw), placed)),
      ...remarksOf(r.remarks, c.peers, (said) => rangesToChunk(concernRanges(said, scope, saw), placed)),
      steps: toChunkRelative(normalizeSteps(r.steps, scope, saw), placed),
      sessions: citedSessions(r.sessions, history, file.path),
      model: model.ref.modelId,
    }
    save(brief)
    noteHistory(pr, brief, key)
    return brief
  }

  /** The chunk's brief: stored, already being written, or written now. */
  async function ensureChunk(prId: string, path: string, index: number): Promise<{ brief: Brief; at: Located }> {
    const at = await locate(prId, path)
    const reason = lowTouchReason(at.file, at.diff || undefined)
    if (reason) return { brief: { ...lowTouchBrief(path, hashOf(deps, at.data, at.file), reason), chunkIndex: index }, at }
    if (!at.diff)
      return { brief: { ...unseenBrief(at.file, hashOf(deps, at.data, at.file), codeHostOf(at.pr.url).name), chunkIndex: index }, at }
    const chunk = at.chunks[index]
    if (!chunk) throw new AppError("invalid_input", "That file has no such chunk.")
    const key = chunkKey(at.file, at.diff, chunk)
    const usable = () => {
      const stored = deps.store.getBrief(prId, path, key)
      return stored && stored.createdAt >= (forcedAt.get(prId) ?? 0) ? stored : undefined
    }

    // Briefs need the authoring sessions, and one written without them may be outdated.
    let outdated = false
    const before = usable()
    if (!before || before.error || wasBlind(prId, path, key, key)) {
      await discovered(prId, new AbortController().signal)
      at.pr = requirePR(deps, prId)
      outdated = Boolean(before && !before.error && at.pr.sessions.length && wasBlind(prId, path, key, key))
    }
    if (closed) throw new AppError("aborted", "MeatFirewall is shutting down.")

    // No await between looking and registering: concurrent requests share one job.
    const stored = usable()
    if (stored && !stored.error && !(outdated && wasBlind(prId, path, key, key))) return { brief: present(stored, at.diff, chunk), at }
    if (tooLarge(prId, stored, key, at.pr.reviewModel ?? deps.store.getSettings().reviewerModel, key))
      throw new AppError("llm_context_too_long", TOO_LARGE)
    const jobKey = `${prId}\0${path}\0${key}`
    let job = chunkJobs.get(jobKey)
    if (!job) {
      const controller = new AbortController()
      const promise = generateChunk(at, chunk, key, controller.signal).then(async (brief) => {
        // Announce it only where the chunk still exists.
        const now = await locate(prId, path).catch(() => undefined)
        const moved = now && findChunk(now, key, chunk.index)
        if (now && moved && !controller.signal.aborted) deps.events.emit("brief.updated", { prId, brief: present(brief, now.diff, moved) })
        return brief
      })
      const created: ChunkJob = { prId, controller, promise }
      job = created
      chunkJobs.set(jobKey, created)
      const remove = () => {
        if (chunkJobs.get(jobKey) === created) chunkJobs.delete(jobKey)
      }
      promise.then(remove, remove)
    }
    let brief: Brief
    try {
      brief = await job.promise
    } catch (err) {
      if (!outdated || !stored || toAppError(err).code === "aborted") throw err
      forgetBlind(prId, path, key)
      brief = stored
    }
    const now = await locate(prId, path).catch(() => at)
    const moved = findChunk(now, key, index)
    if (!moved) throw new AppError("head_moved", "The pull request changed while this chunk was being briefed.")
    return { brief: present(brief, now.diff, moved), at: now }
  }

  function track(p: Promise<unknown>): void {
    background.add(p)
    void p.finally(() => background.delete(p))
  }

  async function chunk({ prId, path, chunkIndex }: Params<"briefs.chunk">): Promise<Result<"briefs.chunk">> {
    const { brief, at } = await ensureChunk(prId, path, chunkIndex)
    // Only a direct request prefetches, and only the next chunk.
    if (chunkIndex + 1 < at.chunks.length) {
      track(
        ensureChunk(prId, path, chunkIndex + 1).catch((err) =>
          deps.logger.warn("chunk prefetch failed", { prId, code: toAppError(err).code }),
        ),
      )
    }
    return { brief }
  }

  // ------------------------------------------------------------ comments of others

  /** Marks what has nothing for a reviewer. Until then, and when it fails, every comment is shown. */
  async function judge({ prId }: Params<"comments.judge">): Promise<void> {
    if (closed) throw new AppError("aborted", "MeatFirewall is shutting down.")
    const pr = requirePR(deps, prId)
    const busy = judging.get(prId)
    if (busy) return busy.promise
    const controller = new AbortController()
    const work = async () => {
      const all = readable((await deps.github.threads(pr)).data)
      const asked = batch(unjudged(all, readVerdicts(deps.store, prId)))
      if (!asked.length || controller.signal.aborted) return
      const model = resolveModel(deps, pr)
      const data = await loadPR(deps, pr)
      const { data: reply } = await askJSON(
        model,
        (b) => ({ system: JUDGE_SYSTEM, ...judgePrompt(wrap, pr, data, asked, b) }),
        judgeReply,
        controller.signal,
      )
      if (controller.signal.aborted || !deps.store.getPR(prId)) return
      saveVerdicts(deps.store, prId, all, asked, reply)
      deps.events.emit("comments.changed", { prId })
    }
    const promise = work().finally(() => judging.get(prId)?.controller === controller && judging.delete(prId))
    judging.set(prId, { controller, promise })
    return promise
  }

  function cancel(prId: string): void {
    judging.get(prId)?.controller.abort()
    judging.delete(prId)
    runs.get(prId)?.controller.abort()
    runs.delete(prId)
    states.delete(prId)
    forcedAt.delete(prId)
    noContextFor.delete(prId)
    abortChunks(prId)
  }

  return {
    get,
    start,
    chunk,
    judge,
    cancel,
    close(): void {
      closed = true
      for (const prId of [...runs.keys(), ...judging.keys()]) cancel(prId)
      for (const job of chunkJobs.values()) job.controller.abort()
    },
    async idle(): Promise<void> {
      for (;;) {
        const pending: Promise<unknown>[] = [
          ...[...runs.values()].map((r) => r.finished),
          ...[...chunkJobs.values(), ...judging.values()].map((j) => j.promise),
          ...background,
        ]
        if (pending.length === 0) return
        await Promise.allSettled(pending)
      }
    },
  }
}
