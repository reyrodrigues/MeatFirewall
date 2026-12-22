/** The prs.*, files.* and verdicts.set methods. */
import { AppError, isLargeFile, isPureRename, searchPR, type ChunkProgress, type DiffChunk, type ErrorCode, type FileState, type PRDetails, type PRFile, type PRRecord, type PRSummary, type PRView, type SessionRef, type Verdict } from "@meatfirewall/shared"
import { validRepo } from "../github/url.ts"
import { keyedQueue, singleFlight } from "./async.ts"
import { chunkKeys } from "./chunkkeys.ts"
import type { ServerDeps } from "./deps.ts"
import type { Handlers } from "./dispatch.ts"
import { errorInfo, safeError } from "./errors.ts"
import type { Fetched, Store } from "../ports.ts"
import { lowTouchReason } from "./lowtouch.ts"
import { orderFiles } from "./order.ts"
import { lacksContext, readWritten } from "../review/written.ts"

type PrMethods = Extract<keyof Handlers, `prs.${string}` | `files.${string}` | "verdicts.set" | "search.pr">

/** GitHub was not reached, so a failed diff says nothing about whether GitHub has one. */
const UNREACHABLE: ReadonlySet<ErrorCode> = new Set(["offline", "network", "timeout", "tool_missing", "gh_unauthenticated", "aborted", "conflict"])

type Settled<T> = ({ ok: true } & Fetched<T>) | { ok: false; error: { code: ErrorCode; message: string } }

const sessionKey = (s: Pick<SessionRef, "agent" | "sessionId">) => `${s.agent}:${s.sessionId}`
const fileKey = (prId: string, path: string) => `${prId}\0${path}`

export function parsePRUrl(url: string): { owner: string; repo: string; number: number; url: string } | undefined {
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return undefined
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined
  if (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com") return undefined
  const m = parsed.pathname.match(/^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,9})(?:\/.*)?$/)
  if (!m) return undefined
  const [, owner, repo, number] = m as unknown as [string, string, string, string]
  // The same rule as the GitHub client, which would refuse this PR on every later request.
  if (!validRepo(owner, repo) || !Number.isSafeInteger(Number(number))) return undefined
  return { owner, repo, number: Number(number), url: `https://github.com/${owner}/${repo}/pull/${number}` }
}

const discoverers = new WeakMap<Store, (prId: string) => Promise<void>>()

/**
 * Resolves once session discovery for the PR has run: the one in flight, or one started now
 * if it never ran. For briefs, which are poor without the authoring sessions.
 */
export const awaitDiscovery = (store: Store, prId: string): Promise<void> => discoverers.get(store)?.(prId) ?? Promise.resolve()

export function createPrHandlers(deps: ServerDeps): { handlers: Pick<Handlers, PrMethods>; refreshInBackground(prId: string): void; idle(): Promise<void> } {
  const { store, github, sessions, diff: diffTools, logger, events, clock } = deps

  const flights = singleFlight()
  const discoveries = singleFlight()
  const writes = keyedQueue()
  const background = new Set<Promise<unknown>>()
  /** Hash of each file's diff as last sent by files.diff, and by prs.get. */
  const viewed = new Map<string, string>()
  const listed = new Map<string, string>()
  const lastDetails = new Map<string, PRDetails>()

  const requirePR = (prId: string): PRRecord => {
    const pr = store.getPR(prId)
    if (!pr) throw new AppError("not_found", "That pull request is not in MeatFirewall")
    return pr
  }

  // A forced fetch may stand in for an unforced one, never the other way round.
  function shared<T>(kind: string, pr: PRRecord, force: boolean, fetch: () => Promise<T>): Promise<T> {
    const forced = `${kind}:${pr.id}:force`
    const key = force || flights.has(forced) ? forced : `${kind}:${pr.id}`
    return flights.run(key, fetch)
  }
  const details = (pr: PRRecord, force = false) => shared("details", pr, force, () => github.details(pr, { force }))
  const files = (pr: PRRecord, force = false) => shared("files", pr, force, () => github.files(pr, { force }))
  const diffs = (pr: PRRecord, force = false) => shared("diffs", pr, force, () => github.diffs(pr, { force }))
  const viewer = () => flights.run("viewer", () => github.viewer()).catch(() => undefined)

  const settle = <T>(p: Promise<Fetched<T>>): Promise<Settled<T>> =>
    p.then(
      (r) => ({ ok: true as const, ...r }),
      (err) => ({ ok: false as const, error: safeError(err) }),
    )

  async function optional<T>(what: string, work: () => Promise<T> | T): Promise<T | undefined> {
    try {
      return await work()
    } catch (err) {
      logger.warn(`${what} failed`, errorInfo(err))
      return undefined
    }
  }

  function track(work: Promise<unknown>): void {
    const task: Promise<unknown> = work.catch((err) => logger.warn("background task failed", errorInfo(err))).finally(() => background.delete(task))
    background.add(task)
  }

  /** One file's diff and hash. Throws when GitHub cannot be reached and nothing is cached. */
  async function fileDiffOf(pr: PRRecord, path: string) {
    const [list, byFile] = await Promise.all([files(pr), settle(diffs(pr))])
    const file = list.data.find((f) => f.path === path)
    if (!file) throw new AppError("not_found", "That file is not part of the pull request")
    if (!byFile.ok && UNREACHABLE.has(byFile.error.code)) throw new AppError(byFile.error.code, byFile.error.message)
    const text = diffTools.fileDiff(file, byFile.ok ? byFile.data : {})
    return { file, diff: text, hash: diffTools.diffHash(file, text) }
  }

  const chunksOf = (file: PRFile, text: string | undefined): DiffChunk[] => (isLargeFile(file) && text ? diffTools.chunkDiff(text).chunks : [])

  /** A chunk stays reviewed only while its content is the same, wherever it now sits. */
  function currentProgress(saved: ChunkProgress | undefined, keys: string[]): ChunkProgress {
    const done = new Set((saved?.reviewed ?? []).flatMap((_, i) => saved!.keys?.[i] ?? []))
    const reviewed = keys.flatMap((key, i) => (done.has(key) ? [i] : []))
    const current = Math.min(saved?.current ?? 0, keys.length - 1)
    return { current, total: keys.length, reviewed, keys: reviewed.map((i) => keys[i]!) }
  }

  // -------------------------------------------------------------- discovery

  function discover(prId: string, force = false): Promise<void> {
    const pr = store.getPR(prId)
    // One in flight (a forced one) is still worth waiting for.
    if (!pr || (pr.discoveredAt && !force && !discoveries.has(prId))) return Promise.resolve()
    const work = discoveries.run(prId, async () => {
      const list = await files(pr)
      const info = await details(pr).catch(() => undefined)
      const found = await sessions.discover(pr, list.data, info?.data)
      let changed = false
      const saved = store.updatePR(prId, (fresh) => {
        const known = new Set(fresh.sessions.map(sessionKey))
        const added = found.sessions.filter((s) => !known.has(sessionKey(s)) && known.add(sessionKey(s)))
        const directory = fresh.directory ?? found.directory
        changed = added.length > 0 || directory !== fresh.directory
        return { ...fresh, sessions: [...fresh.sessions, ...added], directory, discoveredAt: clock.now(), updatedAt: clock.now() }
      })
      if (saved && changed) {
        events.emit("pr.updated", { prId })
        events.emit("prs.changed", {})
      }
    })
    track(work)
    return work.catch(() => {})
  }

  discoverers.set(store, (prId) => discover(prId))

  // -------------------------------------------------------------- prs.get

  async function view(prId: string, force: boolean): Promise<PRView> {
    const pr = requirePR(prId)
    const [info, list, byFile, login] = await Promise.all([settle(details(pr, force)), settle(files(pr, force)), settle(diffs(pr, force)), viewer()])
    const fileList = list.ok ? list.data : []
    const [map, transcripts] = await Promise.all([
      optional("mapping files to sessions", () => sessions.fileMap(pr, fileList)),
      optional("reading transcripts", () => sessions.transcripts(pr)),
    ])

    // Read local state after the slow work, so writes made meanwhile are included.
    const record = requirePR(prId)
    if (info.ok) {
      lastDetails.set(prId, info.data)
      if (!info.stale) listFailures.delete(prId)
    }
    const patterns = store.getSettings().lowTouchPatterns
    const states = new Map<string, FileState>(store.listFileStates(prId).map((s) => [s.path, s]))
    const briefs = store.listBriefs(prId)
    const briefByPath = new Map(briefs.map((b) => [b.path, b]))
    const diffText = byFile.ok ? byFile.data : {}
    const unverifiable = !byFile.ok && UNREACHABLE.has(byFile.error.code)

    const rows = fileList.map((f) => {
      const text = diffTools.fileDiff(f, diffText)
      const hash = diffTools.diffHash(f, text)
      if (!unverifiable) listed.set(fileKey(prId, f.path), hash)
      const state = states.get(f.path)
      const brief = briefByPath.get(f.path)
      const ruled = lowTouchReason(f, text, patterns)
      // A brief cannot excuse a file with nothing to show: only the rules can prove that harmless.
      const briefed = text && brief?.lowTouch && brief.diffHash === hash ? (brief.lowTouchReason ?? "Low-touch change.") : undefined
      const reason = ruled ?? briefed
      const chunks = chunksOf(f, text)
      return {
        path: f.path,
        previousPath: f.previousPath ?? null,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        hasDiff: Boolean(text),
        sessionCount: map?.byFile[f.path]?.length ?? 0,
        large: isLargeFile(f),
        pureRename: isPureRename(f, text),
        lowTouch: reason !== undefined,
        lowTouchReason: reason ?? null,
        noDiffReason: !text && reason === undefined ? "GitHub gave no diff" : null,
        diffHash: hash,
        // Marked for another diff is not marked. States from before hashes were kept go by the verdict's.
        reviewed: Boolean(state?.reviewed) && (state!.reviewedHash ?? state!.verdict?.diffHash ?? hash) === hash,
        verdict: state?.verdict ?? null,
        verdictStale: Boolean(state?.verdict) && (unverifiable || state!.verdict!.diffHash !== hash),
        progress: chunks.length ? currentProgress(state?.progress, chunkKeys(text!, chunks)) : null,
      }
    })

    const remote = store.getRemoteContext(prId)
    let remoteContext: PRView["remoteContext"] = null
    if (remote) {
      const context = remote.context as { files?: Record<string, unknown>; sessions?: unknown[] } | null
      const said = deps.remoteContext.forReviewer(prId)
      remoteContext = {
        url: remote.url,
        author: remote.author,
        updatedAt: remote.updatedAt,
        files: Object.keys(context?.files ?? {}).length,
        sessions: context?.sessions?.length ?? 0,
        reusedBriefs: rows.filter((r) => deps.remoteContext.brief(prId, r.path, r.diffHash)).length,
        note: said?.note,
        // A flag on an older version may already be dealt with.
        flags: (said?.flags ?? []).filter((f) => rows.some((r) => r.path === f.path && r.diffHash === f.diffHash)).map(({ path, note }) => ({ path, note })),
      }
    }

    const results = [info, list, byFile]
    const stale = results.some((r) => r.ok && r.stale)
    // A diff GitHub refuses (too large) is covered by the per-file patches, so it is not an error.
    const failed = [info, list, byFile].find((r): r is Extract<Settled<never>, { ok: false }> => !r.ok && (r !== byFile || unverifiable))
    let error = failed?.error ?? null
    const cause = results.flatMap((r) => (r.ok && r.stale && r.cause ? [r.cause] : []))[0]
    if (!error && cause) error = safeError(cause)
    if (!error && stale) {
      error = (await optional("looking for gh", () => deps.tools.resolve("gh")))
        ? { code: "offline", message: "GitHub could not be reached. Showing saved data." }
        : { code: "tool_missing", message: "The GitHub CLI (gh) was not found. Showing saved data." }
    }

    return {
      pr: record,
      details: info.ok ? info.data : null,
      files: rows,
      order: orderFiles(rows, briefs),
      sessions: record.sessions.map((s) => ({
        agent: s.agent,
        sessionId: s.sessionId,
        touchedFiles: map?.sessionHits[sessionKey(s)] ?? 0,
        evidence: s.evidence ?? [],
        firstAsk:
          transcripts?.find((t) => sessionKey(t.ref) === sessionKey(s))?.messages.find((m) => m.role === "user" && m.text.trim())?.text.trim().slice(0, 300) ?? null,
      })),
      viewer: login ? { login, isAuthor: info.ok && info.data.author.toLowerCase() === login.toLowerCase() } : null,
      remoteContext,
      writtenContext: lacksContext(store, record) ? (readWritten(store, prId)?.context ?? null) : null,
      stale,
      error,
    }
  }

  // -------------------------------------------------------------- prs.list

  const listFailures = new Map<string, { until: number; delay: number }>()

  /** Details for the list: whatever arrives within the budget, else the last ones seen. */
  async function listDetails(pr: PRRecord): Promise<PRDetails | undefined> {
    const budget = deps.listBudgetMs ?? 3000
    const failed = listFailures.get(pr.id)
    if (failed && clock.now() < failed.until) return lastDetails.get(pr.id)
    const backOff = () => {
      const delay = Math.min((listFailures.get(pr.id)?.delay ?? 15_000) * 2, 300_000)
      listFailures.set(pr.id, { delay, until: clock.now() + delay })
    }
    let late = false
    /** What the list went out with when the budget ran out. */
    let shown: string | undefined
    const fetch = details(pr).then(
      (r) => {
        if (r.stale) {
          backOff()
          // Old data never replaces what has been seen, and announces nothing.
          if (!lastDetails.has(pr.id)) lastDetails.set(pr.id, r.data)
          return r.data
        }
        listFailures.delete(pr.id)
        lastDetails.set(pr.id, r.data)
        // Listeners list again, so only news is announced: otherwise a slow network never stops.
        if (late && JSON.stringify(r.data) !== shown) events.emit("prs.changed", {})
        return r.data
      },
      () => void backOff(),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        late = true
        shown = JSON.stringify(lastDetails.get(pr.id))
        resolve(undefined)
      }, budget)
    })
    const data = await Promise.race([fetch, timeout])
    clearTimeout(timer)
    return data ?? lastDetails.get(pr.id)
  }

  async function list(): Promise<PRSummary[]> {
    const prs = store.listPRs().sort((a, b) => b.createdAt - a.createdAt)
    const found: (PRDetails | undefined)[] = new Array(prs.length)
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(6, prs.length) }, async () => {
        while (next < prs.length) {
          const i = next++
          found[i] = await listDetails(prs[i]!)
        }
      }),
    )
    return prs.map((pr, i) => ({
      id: pr.id,
      url: pr.url,
      owner: pr.owner,
      repo: pr.repo,
      number: pr.number,
      title: found[i]?.title ?? null,
      author: found[i]?.author ?? null,
      agent: pr.agent,
      sessionCount: pr.sessions.length,
      files: found[i]?.changedFiles ?? null,
      additions: found[i]?.additions ?? null,
      deletions: found[i]?.deletions ?? null,
      createdAt: pr.createdAt,
    }))
  }

  // -------------------------------------------------------------- handlers

  const handlers: Pick<Handlers, PrMethods> = {
    "prs.list": async () => ({ prs: await list() }),

    "prs.get": async ({ prId }) => {
      const result = await view(prId, false)
      discover(prId)
      return result
    },

    "prs.add": ({ url }) => {
      const parsed = parsePRUrl(url)
      if (!parsed) throw new AppError("invalid_url", "That is not a GitHub pull request URL")
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
      let pr = store.listPRs().find((p) => p.number === parsed.number && same(p.owner, parsed.owner) && same(p.repo, parsed.repo))
      if (!pr) {
        const now = clock.now()
        pr = { id: `${parsed.owner}-${parsed.repo}-${parsed.number}`, ...parsed, agent: "manual", sessions: [], createdAt: now, updatedAt: now }
        // `a-b/c` and `a/b-c` share an id: never overwrite a different PR.
        if (store.getPR(pr.id)) throw new AppError("conflict", "Another pull request already uses this name")
        store.putPR(pr)
        events.emit("prs.changed", {})
      }
      const added = pr
      // So the list shows the title without waiting to be asked twice.
      track(details(added).then((r) => (lastDetails.set(added.id, r.data), events.emit("prs.changed", {}))))
      discover(added.id)
      return { prId: added.id }
    },

    "prs.remove": async ({ prId }) => {
      await optional("stopping reviews", () => deps.reviews.forget(prId))
      store.deletePR(prId)
      lastDetails.delete(prId)
      for (const map of [viewed, listed]) for (const key of map.keys()) if (key.startsWith(`${prId}\0`)) map.delete(key)
      events.emit("prs.changed", {})
      return { ok: true }
    },

    "prs.refresh": async ({ prId }) => {
      const result = await view(prId, true)
      discover(prId, true)
      events.emit("pr.updated", { prId })
      events.emit("prs.changed", {})
      return result
    },

    "files.diff": async ({ prId, path }) => {
      const pr = requirePR(prId)
      const { file, diff, hash } = await fileDiffOf(pr, path)
      viewed.set(fileKey(prId, path), hash)
      const chunks = chunksOf(file, diff)
      let progress: ChunkProgress | null = null
      if (chunks.length) {
        requirePR(prId)
        const keys = chunkKeys(diff!, chunks)
        progress = store.updateFileState(prId, path, (s) => ({ ...s, progress: currentProgress(s.progress, keys) })).progress ?? null
      }
      return { diff: diff ?? null, diffHash: hash, large: isLargeFile(file), chunks, progress }
    },

    "search.pr": async ({ prId, query }) => {
      const pr = requirePR(prId)
      const [list, byFile] = await Promise.all([files(pr), settle(diffs(pr))])
      const sources = list.data.map((file) => {
        const text = diffTools.fileDiff(file, byFile.ok ? byFile.data : {})
        return { path: file.path, diff: text, hash: diffTools.diffHash(file, text), chunks: chunksOf(file, text) }
      })
      const byPath = new Map(sources.map((s) => [s.path, s]))
      const keys = new Map<string, string[]>()
      const briefs = store.listBriefs(prId).flatMap((b) => {
        const source = byPath.get(b.path)
        if (!source) return []
        if (b.chunkIndex === undefined) return source.hash === b.diffHash ? [b] : []
        // Chunks move when the diff changes: point at where this one is now, if it is still there.
        if (!keys.has(b.path)) keys.set(b.path, source.diff && source.chunks.length ? chunkKeys(source.diff, source.chunks) : [])
        const chunkIndex = keys.get(b.path)!.indexOf(b.diffHash)
        return chunkIndex < 0 ? [] : [{ ...b, chunkIndex }]
      })
      return { ...searchPR({ files: sources, briefs, messages: store.listMessages(prId) }, query), noDiff: !byFile.ok && !sources.some((s) => s.diff) }
    },

    "files.sessions": async ({ prId, path }) => {
      const pr = requirePR(prId)
      const list = await files(pr)
      const map = await sessions.fileMap(pr, list.data)
      return { sessions: map.byFile[path] ?? [] }
    },

    "files.focus": ({ prId, path, chunkIndex, markReviewed }) =>
      writes(fileKey(prId, path), async () => {
        const pr = requirePR(prId)
        store.updatePR(prId, (p) => ({ ...p, autopilotPath: path, updatedAt: clock.now() }))
        // Offline with nothing cached: the position is saved, there is just no chunk progress.
        const loaded = await optional("loading a focused file", () => fileDiffOf(pr, path))
        const chunks = loaded ? chunksOf(loaded.file, loaded.diff) : []
        const total = chunks.length
        if (!total) return { progress: null }
        const keys = chunkKeys(loaded!.diff!, chunks)
        // The index names a chunk of what was on screen. If that has changed since, mark nothing.
        const seen = viewed.get(fileKey(prId, path))
        const marked = seen === undefined || seen === loaded!.hash ? markReviewed : undefined
        requirePR(prId)
        const inRange = (i: number) => i >= 0 && i < total
        let previous: ChunkProgress | undefined
        const state = store.updateFileState(prId, path, (s) => {
          const before = (previous = currentProgress(s.progress, keys))
          const done = new Set(before.reviewed)
          if (marked !== undefined && inRange(marked)) done.add(marked)
          const reviewed = [...done].sort((a, b) => a - b)
          const current = chunkIndex === undefined ? before.current : Math.min(Math.max(0, chunkIndex), total - 1)
          return { ...s, progress: { current, total, reviewed, keys: reviewed.map((i) => keys[i]!) } }
        })
        // Only a change is announced: listeners re-read, and re-reading must not announce again.
        const shown = (p: ChunkProgress | undefined) => JSON.stringify(p && [p.current, p.reviewed])
        if (shown(previous) !== shown(state.progress)) events.emit("pr.updated", { prId })
        return { progress: state.progress ?? null }
      }),

    "files.setReviewed": ({ prId, path, reviewed }) =>
      writes(fileKey(prId, path), async () => {
        const pr = requirePR(prId)
        // Marked for what the person was shown, as a verdict is.
        const key = fileKey(prId, path)
        const hash = reviewed ? (viewed.get(key) ?? listed.get(key) ?? (await optional("loading a reviewed file", () => fileDiffOf(pr, path)))?.hash) : undefined
        requirePR(prId)
        let changed = false
        store.updateFileState(prId, path, (s) => {
          changed = s.reviewed !== reviewed || (reviewed && s.reviewedHash !== hash)
          return { ...s, reviewed, reviewedHash: hash }
        })
        if (changed) events.emit("pr.updated", { prId })
        return { ok: true as const }
      }),

    // Queued per file, so that quick changes of mind land in the order they were made.
    "verdicts.set": ({ prId, path, verdict, note, diffHash: shown }) =>
      writes(fileKey(prId, path), async () => {
        const pr = requirePR(prId)
        /** Announced unless it says what it said already. */
        const save = (next: Verdict | undefined) => {
          const says = (v: Verdict | undefined) => JSON.stringify(v && [v.verdict, v.note ?? "", v.diffHash])
          let changed = false
          store.updateFileState(prId, path, (s) => {
            changed = says(s.verdict) !== says(next)
            return { ...s, verdict: next }
          })
          if (changed) events.emit("pr.updated", { prId })
        }
        if (verdict === "none") {
          save(undefined)
          return { verdict: null }
        }
        // The verdict is for what the person was shown, not for whatever was pushed since.
        const key = fileKey(prId, path)
        const diffHash = shown ?? viewed.get(key) ?? listed.get(key) ?? (await fileDiffOf(pr, path)).hash
        requirePR(prId)
        const trimmed = note?.trim()
        const value = { verdict, at: clock.now(), diffHash, ...(trimmed ? { note: trimmed } : {}) }
        save(value)
        return { verdict: value }
      }),
  }

  /** After `head_moved`: read the PR again and say so, without holding up the error. */
  function refreshInBackground(prId: string): void {
    track(view(prId, true).then(() => events.emit("pr.updated", { prId })))
  }

  return {
    handlers,
    refreshInBackground,
    async idle() {
      while (background.size) await Promise.all(background)
    },
  }
}
