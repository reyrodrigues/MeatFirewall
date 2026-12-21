/**
 * One-way import of the OpenCode plugin's JSON files. Reads only: never writes to,
 * moves or locks anything under `legacyHome`.
 *
 * Repeatable: every imported item is noted in a ledger, so running again neither
 * duplicates it nor brings back what was since changed or deleted in the app.
 */
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  agentKind, brief as briefSchema, chunkProgress, fileTouch, intentMatch, isLargeFile, prFile, prRecord, sessionRef,
  type AgentKind, type Brief, type BriefStep, type PRFile, type PRRecord, type SessionRef,
} from "@meatfirewall/shared"
import { z } from "zod"
import type { DataStore, Store } from "../ports.ts"
import type { ImportLedger } from "./sqlite-store.ts"

/**
 * Old verdicts were not tied to a diff. This value never equals a real diff hash,
 * so they show as "Changed since your verdict" and have to be given again.
 */
export const LEGACY_DIFF_HASH = "legacy-unknown"

const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_CONTEXT_BYTES = 5 * 1024 * 1024
const CATEGORIES = ["prs", "sessions", "verdicts", "progress", "briefs", "remoteContexts", "sessionIndex", "touches"] as const
type Category = (typeof CATEGORIES)[number]

/** `found` = `imported` + `present` + `dropped`. */
export interface ImportCounts {
  found: number
  imported: number
  present: number
  dropped: number
}

export interface ImportResult {
  counts: Record<Category, ImportCounts>
  /** Everything left behind, including things that are not counted above. `reason` never quotes file content. */
  skipped: { item: string; reason: string }[]
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === "string" ? v : "")
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
/** A name that cannot walk out of its folder. */
const safeName = (s: string) => /^[A-Za-z0-9_.-]+$/.test(s) && s !== "." && s !== ".."

/** The plugin's file name for a session's index entry and touch cache. */
const sessionKey = (agent: string, sessionId: string) => `${agent}-${sessionId}`.replace(/[^A-Za-z0-9_.-]/g, "_")

export function importLegacy({ legacyHome, store }: { legacyHome: string; store: Store & Partial<ImportLedger> & Partial<Pick<DataStore, "saveImport">> }): ImportResult {
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, { found: 0, imported: 0, present: 0, dropped: 0 }])) as ImportResult["counts"]
  const skipped: ImportResult["skipped"] = []
  const skip = (item: string, reason: string) => void skipped.push({ item, reason })
  const found = (c: Category) => void counts[c].found++
  const drop = (c: Category, item: string, reason: string) => {
    counts[c].dropped++
    skip(item, reason)
  }
  const seen = (key: string) => store.importSeen?.(key) ?? false
  const mark = (key: string) => store.importMark?.(key)

  function readJson(rel: string): { value: unknown; mtime: number } | { error: string } | undefined {
    const file = path.join(legacyHome, rel)
    try {
      const s = statSync(file)
      if (!s.isFile()) return { error: "not a regular file" }
      if (s.size > MAX_FILE_BYTES) return { error: "file is too large" }
      const text = readFileSync(file, "utf8")
      try {
        return { value: JSON.parse(text), mtime: Math.trunc(s.mtimeMs) }
      } catch {
        return { error: text.trim() ? "not valid JSON (truncated or damaged)" : "empty file" }
      }
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : { error: "could not be read" }
    }
  }

  function list(dir: string): string[] {
    try {
      return readdirSync(path.join(legacyHome, dir)).sort()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") skip(dir, "folder could not be read")
      return []
    }
  }
  const jsonNames = (dir: string) => list(dir).filter((n) => n.endsWith(".json"))

  /** sessionKey → ids, to name touch caches, whose content does not say which session they are. */
  const knownSessions = new Map<string, { agent: AgentKind; sessionId: string }>()
  const know = (s: SessionRef) => knownSessions.set(sessionKey(s.agent, s.sessionId), { agent: s.agent, sessionId: s.sessionId })
  /** The plugin's own reviewer chats are not authoring sessions. */
  const reviewerSessions = new Set<string>()
  const isReviewer = (sessionId: string) => reviewerSessions.has(sessionId)

  // ---------------------------------------------------------------- PR records

  const records: { rel: string; raw: Json; mtime: number }[] = []
  for (const name of jsonNames("prs")) {
    const rel = `prs/${name}`
    found("prs")
    const r = readJson(rel)
    if (!r || "error" in r) drop("prs", rel, r?.error ?? "file disappeared")
    else if (!isObject(r.value)) drop("prs", rel, "not a PR record")
    else {
      records.push({ rel, raw: r.value, mtime: r.mtime })
      if (str(r.value.reviewSessionId)) reviewerSessions.add(str(r.value.reviewSessionId))
    }
  }

  const prIds: string[] = []
  for (const { rel, raw, mtime } of records) {
    const createdAt = num(raw.createdAt) ?? mtime
    const sessions: SessionRef[] = []
    for (const [i, s] of (Array.isArray(raw.sessions) ? raw.sessions : []).entries()) {
      if (isObject(s) && isReviewer(str(s.sessionId))) {
        skip(`${rel} sessions[${i}]`, "the plugin's reviewer chat, not an authoring session")
        continue
      }
      found("sessions")
      const parsed = sessionRef.safeParse(isObject(s) ? { ...s, recordedAt: num(s.recordedAt) ?? createdAt } : s)
      if (parsed.success) {
        sessions.push(parsed.data)
        know(parsed.data)
      } else drop("sessions", `${rel} sessions[${i}]`, "incomplete session")
    }

    const optional = <K extends keyof PRRecord>(key: K, value: unknown): PRRecord[K] | undefined => {
      if (value === undefined || value === null) return undefined
      const r = prRecord.shape[key].safeParse(value)
      if (r.success) return r.data as PRRecord[K]
      skip(`${rel} ${key}`, "unreadable value")
      return undefined
    }
    const candidate = prRecord.safeParse({
      id: raw.id,
      url: raw.url,
      owner: raw.owner,
      repo: raw.repo,
      number: raw.number,
      agent: agentKind.safeParse(raw.agent).data ?? "manual",
      directory: optional("directory", raw.directory),
      branch: optional("branch", raw.branch),
      discoveredAt: optional("discoveredAt", raw.discoveredAt),
      contextComment: optional("contextComment", raw.contextComment),
      submittedReview: optional("submittedReview", raw.submittedReview),
      sessions,
      createdAt,
      updatedAt: num(raw.updatedAt) ?? createdAt,
    })
    if (!candidate.success || !safeName(candidate.data.id) || !candidate.data.url) {
      counts.sessions.dropped += sessions.length
      drop("prs", rel, "incomplete PR record")
      continue
    }
    const pr = candidate.data
    if (raw.reviewModel) skip(`${rel} reviewModel`, "no matching model host: choose a model")
    if (str(raw.reviewSessionId)) skip(`${rel} reviewer chat`, "the old chat lives in OpenCode and is not imported")

    const prKey = `pr:${pr.id}`
    const existing = store.getPR(pr.id)
    if (!existing && seen(prKey)) {
      counts.sessions.dropped += sessions.length
      for (const c of ["verdicts", "progress"] as const) {
        const n = isObject(raw[c]) ? Object.keys(raw[c] as Json).length : 0
        counts[c].found += n
        counts[c].dropped += n
      }
      drop("prs", rel, "removed in the app since it was imported")
      continue
    }
    const sessionLedger = (s: SessionRef) => `prsession:${pr.id}:${sessionKey(s.agent, s.sessionId)}`
    if (!existing) {
      store.putPR(pr)
      counts.prs.imported++
      counts.sessions.imported += sessions.length
    } else {
      counts.prs.present++
      // Only add what the app lacks and has not been given before.
      let added = 0
      store.updatePR(pr.id, (app) => {
        const has = new Set(app.sessions.map((s) => sessionKey(s.agent, s.sessionId)))
        const fresh = sessions.filter((s) => !has.has(sessionKey(s.agent, s.sessionId)) && !seen(sessionLedger(s)))
        added = fresh.length
        const fill: Partial<PRRecord> = {}
        for (const k of ["directory", "branch", "discoveredAt", "contextComment", "submittedReview"] as const) {
          if (app[k] === undefined && pr[k] !== undefined && !seen(`prfield:${pr.id}:${k}`)) Object.assign(fill, { [k]: pr[k] })
        }
        return { ...app, ...fill, sessions: [...app.sessions, ...fresh] }
      })
      counts.sessions.imported += added
      counts.sessions.present += sessions.length - added
    }
    for (const s of sessions) mark(sessionLedger(s))
    for (const k of ["directory", "branch", "discoveredAt", "contextComment", "submittedReview"] as const) {
      if (pr[k] !== undefined) mark(`prfield:${pr.id}:${k}`)
    }
    mark(prKey)
    prIds.push(pr.id)
    importFileStates(pr.id, rel, raw)
  }

  function importFileStates(prId: string, rel: string, raw: Json): void {
    const states = new Map(store.listFileStates(prId).map((s) => [s.path, s]))
    for (const [file, v] of Object.entries(isObject(raw.verdicts) ? raw.verdicts : {})) {
      found("verdicts")
      const item = `${rel} verdict for ${file}`
      const parsed = z.object({ verdict: z.enum(["approved", "changes"]), note: z.string().optional(), at: z.number() }).safeParse(v)
      if (!parsed.success) {
        drop("verdicts", item, "unreadable verdict")
        continue
      }
      const key = `verdict:${prId}:${parsed.data.at}:${file}`
      const current = states.get(file)?.verdict
      // A later verdict from the plugin may replace an earlier imported one, never one given in the app.
      if (seen(key) || (current && (current.diffHash !== LEGACY_DIFF_HASH || current.at >= parsed.data.at))) counts.verdicts.present++
      else {
        states.set(file, store.updateFileState(prId, file, (s) => ({ ...s, verdict: { ...parsed.data, diffHash: LEGACY_DIFF_HASH } })))
        counts.verdicts.imported++
      }
      mark(key)
    }
    for (const [file, p] of Object.entries(isObject(raw.progress) ? raw.progress : {})) {
      found("progress")
      const parsed = chunkProgress.safeParse(p)
      if (!parsed.success) {
        drop("progress", `${rel} progress for ${file}`, "unreadable progress")
        continue
      }
      const key = `progress:${prId}:${file}`
      if (seen(key) || states.get(file)?.progress) counts.progress.present++
      else {
        states.set(file, store.updateFileState(prId, file, (s) => ({ ...s, progress: parsed.data })))
        counts.progress.imported++
      }
      mark(key)
    }
  }

  // ---------------------------------------------------------------- per-PR cache: briefs and imported context

  /** The plugin's cached diffs and file list, needed to turn hunk numbers into diff rows. */
  function cachedDiffs(dir: string): { files: Map<string, PRFile>; diffs: Json } {
    const data = (name: string) => {
      const r = readJson(`${dir}/${name}`)
      return r && !("error" in r) && isObject(r.value) ? r.value.data : undefined
    }
    const rawFiles = data("files.json")
    const files = new Map<string, PRFile>()
    for (const f of Array.isArray(rawFiles) ? rawFiles : []) {
      const parsed = prFile.safeParse(f)
      if (parsed.success) files.set(parsed.data.path, parsed.data)
    }
    const diffs = data("diff.json")
    return { files, diffs: isObject(diffs) ? diffs : {} }
  }

  /** The PR's author as the plugin cached it, or "". */
  function authorOf(dir: string): string {
    const details = readJson(`${dir}/details.json`)
    return details && !("error" in details) && isObject(details.value) && isObject(details.value.data) ? str(details.value.data.author) : ""
  }

  function importBriefs(prId: string, dir: string): void {
    const rel = `${dir}/prereview.json`
    const r = readJson(rel)
    if (!r) return
    if ("error" in r) return skip(rel, r.error)
    if (!isObject(r.value) || !isObject(r.value.briefs)) return skip(rel, "not a pre-review")
    const cache = cachedDiffs(dir)
    const prAuthor = authorOf(dir).toLowerCase()
    const reviewModel = str(r.value.model)
    for (const [file, b] of Object.entries(r.value.briefs)) {
      found("briefs")
      const item = `${rel} brief for ${file}`
      if (!isObject(b)) drop("briefs", item, "unreadable brief")
      else if (b.error) drop("briefs", item, "the old pre-review failed for this file")
      else {
        const key = `brief:${prId}:${file}`
        if (seen(key) || store.getBrief(prId, file)) {
          counts.briefs.present++
          mark(key)
          continue
        }
        const converted = convertBrief(file, b, reviewModel, r.mtime, cache)
        if (!converted) {
          drop("briefs", item, "incomplete brief")
          continue
        }
        // The plugin took briefs from a comment by anyone; only the PR author's are wanted.
        const { origin, importedFrom } = converted.brief
        if (origin === "imported" && (!prAuthor || importedFrom?.toLowerCase() !== prAuthor)) {
          drop("briefs", item, "taken from a comment that cannot be confirmed as the PR author's")
          continue
        }
        if (converted.lostSteps) skip(`${item} steps`, "step notes dropped: they cannot be matched to rows of the current diff")
        store.putBrief(prId, converted.brief)
        counts.briefs.imported++
        mark(key)
      }
    }
  }

  function importRemoteContext(prId: string, dir: string): void {
    const rel = `${dir}/remote-context.json`
    const r = readJson(rel)
    if (!r) return
    found("remoteContexts")
    if ("error" in r) return drop("remoteContexts", rel, r.error)
    const v = r.value
    const context = isObject(v) ? v.context : undefined
    if (!isObject(v) || !str(v.url) || !str(v.author) || !isObject(context) || context.v !== 1 || context.tool !== "meatfirewall" || !isObject(context.files)) {
      return drop("remoteContexts", rel, "not an imported review context")
    }
    if (Buffer.byteLength(JSON.stringify(context)) > MAX_CONTEXT_BYTES) return drop("remoteContexts", rel, "larger than 5 MB")
    // The plugin accepted a context comment from anyone, so prove it was the PR author's.
    const prAuthor = authorOf(dir)
    if (!prAuthor || prAuthor.toLowerCase() !== str(v.author).toLowerCase()) {
      return drop("remoteContexts", rel, "cannot confirm the PR author wrote it; it is fetched again from GitHub")
    }
    const key = `context:${prId}`
    if (seen(key) || store.getRemoteContext(prId)) counts.remoteContexts.present++
    else {
      store.putRemoteContext(prId, { url: str(v.url), author: str(v.author), updatedAt: str(v.updatedAt), context })
      counts.remoteContexts.imported++
    }
    mark(key)
  }

  for (const name of list("cache")) {
    if (name === "_tmp" || name.startsWith(".")) continue
    if (!safeName(name) || !prIds.includes(name) || !store.getPR(name)) {
      skip(`cache/${name}`, "no imported PR for this cache")
      continue
    }
    // details, files and diff caches are not copied: GitHub is asked again.
    importBriefs(name, `cache/${name}`)
    importRemoteContext(name, `cache/${name}`)
  }

  // ---------------------------------------------------------------- session index

  for (const name of jsonNames("sessions")) {
    const rel = `sessions/${name}`
    const r = readJson(rel)
    const value = r && !("error" in r) ? r.value : undefined
    if (isObject(value) && isReviewer(str(value.sessionId))) {
      skip(rel, "the plugin's reviewer chat, not an authoring session")
      continue
    }
    found("sessionIndex")
    const parsed = sessionRef.safeParse(value)
    if (!parsed.success) {
      drop("sessionIndex", rel, r && "error" in r ? r.error : "incomplete session")
      continue
    }
    know(parsed.data)
    // recordSession keeps the newer of the two, so a changed legacy entry may refresh an older one.
    const key = `index:${parsed.data.recordedAt}:${sessionKey(parsed.data.agent, parsed.data.sessionId)}`
    if (seen(key)) counts.sessionIndex.present++
    else {
      store.recordSession(parsed.data)
      counts.sessionIndex.imported++
      mark(key)
    }
  }

  // ---------------------------------------------------------------- touch caches

  for (const name of jsonNames("touches")) {
    const rel = `touches/${name}`
    const key = name.slice(0, -".json".length)
    const agent = agentKind.options.find((a) => key.startsWith(`${a}-`))
    const ref = knownSessions.get(key) ?? (agent ? { agent, sessionId: key.slice(agent.length + 1) } : undefined)
    if (ref && isReviewer(ref.sessionId)) continue
    found("touches")
    const r = readJson(rel)
    const parsed = r && !("error" in r) ? z.object({ sig: z.string(), touches: z.array(fileTouch) }).safeParse(r.value) : undefined
    if (!ref || !ref.sessionId) drop("touches", rel, "cannot tell which session this is")
    else if (!parsed?.success) drop("touches", rel, r && "error" in r ? r.error : "unreadable touch cache")
    else if (seen(`touches:${key}`) || store.getTouches(ref)) {
      counts.touches.present++
      mark(`touches:${key}`)
    } else {
      store.putTouches(ref, parsed.data)
      counts.touches.imported++
      mark(`touches:${key}`)
    }
  }

  store.saveImport?.({ counts, skipped })
  return { counts, skipped }
}

// ---------------------------------------------------------------- briefs

function convertBrief(file: string, b: Json, reviewModel: string, mtime: number, cache: { files: Map<string, PRFile>; diffs: Json }): { brief: Brief; lostSteps: boolean } | undefined {
  const lowTouch = b.lowTouch === true
  const severity = num(b.severity)
  const diffHash = str(b.diffHash)
  if (!diffHash || (!lowTouch && (severity === undefined || !str(b.title)))) return undefined
  const model = str(b.model) || reviewModel
  const imported = /^imported from @(\S+)/.exec(model)?.[1]
  const notes = Array.isArray(b.steps) ? b.steps.filter(isObject).filter((s) => str(s.note) && num(s.index) !== undefined) : []
  const steps = notes.length ? stepsFromHunks(cache.files.get(file), cache.diffs[file], diffHash, notes) : []
  const parsed = briefSchema.safeParse({
    v: 2,
    path: file,
    lowTouch,
    lowTouchReason: str(b.lowTouchReason) || undefined,
    severity: lowTouch ? 0 : Math.min(5, Math.max(1, Math.round(severity ?? 3))),
    title: str(b.title),
    what: str(b.what),
    why: str(b.why),
    intent: intentMatch.safeParse(b.intent).data ?? "unexplained",
    concerns: strings(b.concerns),
    steps,
    sessions: strings(b.sessions),
    diffHash,
    model: model || undefined,
    origin: imported ? "imported" : "local",
    importedFrom: imported,
    createdAt: num(b.createdAt) ?? mtime,
  })
  return parsed.success ? { brief: parsed.data, lostSteps: !lowTouch && notes.length > 0 && steps.length === 0 } : undefined
}

/**
 * Old step k is the k-th @@ hunk. Rows can only be worked out from the very diff
 * the brief was written for; large files used chunk numbers, so they get none.
 */
function stepsFromHunks(file: PRFile | undefined, cached: unknown, diffHash: string, notes: Json[]): BriefStep[] {
  if (!file || isLargeFile(file)) return []
  // Same two functions as the plugin's fileDiff and diffHashFor.
  let diff = typeof cached === "string" && cached ? cached : undefined
  if (!diff && file.patch) {
    const from = file.previousPath ?? file.path
    diff = [`diff --git a/${from} b/${file.path}`, `--- ${file.status === "added" ? "/dev/null" : `a/${from}`}`, `+++ ${file.status === "removed" ? "/dev/null" : `b/${file.path}`}`, file.patch].join("\n")
  }
  const hash = createHash("sha1").update(`${diff ?? ""}|${file.status}|${file.previousPath ?? ""}`).digest("hex").slice(0, 16)
  if (!diff || hash !== diffHash) return []
  const lines = diff.split("\n")
  const starts = lines.flatMap((l, i) => (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(l) ? [i] : []))
  const last = lines.at(-1) === "" ? lines.length - 2 : lines.length - 1
  return starts.flatMap((start, k) => {
    const note = notes.filter((n) => n.index === k).map((n) => str(n.note)).join(" ")
    return note ? [{ title: `Step ${k + 1}`, note, rows: [[start, (starts[k + 1] ?? last + 1) - 1] as [number, number]] }] : []
  })
}
