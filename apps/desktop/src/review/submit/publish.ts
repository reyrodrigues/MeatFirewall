import { useCallback, useEffect, useRef, useState } from "react"
import { AppError, toAppError, type ContextPreview, type CoreClient, type FileRow, type SubmitPlan } from "@meatfirewall/shared"
import { isSupervised } from "../../bridge/status.ts"

export const MAYBE_POSTED = "The review may have been posted; check the pull request before trying again"

/** How the core's host words a call it lost: the answer never came, so the outcome is unknown. */
const lostCall = (err: AppError) =>
  (err.code === "internal" || err.code === "timeout") && /^The core (stopped|is not running|did not answer|took too long)/.test(err.message)

export const isInterrupted = (err: AppError): boolean => err.message === MAYBE_POSTED

/**
 * Runs a call that writes to the pull request, once. If the core dies meanwhile it rejects with
 * `MAYBE_POSTED`, and whatever the call answers later is ignored.
 */
export function publishOnce<T>(core: CoreClient, call: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false
    let restarts: number | undefined
    let stop: (() => void) | undefined
    const finish = (settle: () => void) => {
      if (done) return
      done = true
      stop?.()
      settle()
    }
    const lost = () => finish(() => reject(new AppError("internal", MAYBE_POSTED)))
    if (isSupervised(core)) {
      stop = core.watchStatus((status) => {
        restarts ??= status.restarts
        if (status.state === "restarting" || status.state === "failed" || status.state === "stopped" || status.restarts > restarts) lost()
      })
    }
    if (done) return stop?.()
    call().then(
      (value) => finish(() => resolve(value)),
      (raw) => {
        const err = toAppError(raw)
        if (lostCall(err)) lost()
        else finish(() => reject(err))
      },
    )
  })
}

const named = (label: string, paths: ReadonlyArray<string>) => (paths.length ? [`${label}: ${paths.join(", ")}`] : [])
const added = <T>(before: ReadonlyArray<T>, after: ReadonlyArray<T>) => after.filter((x) => !before.includes(x))

/** In words, what differs between the plan the person saw and the one that holds now. */
export function describePlanChanges(before: SubmitPlan, after: SubmitPlan): string[] {
  const old = new Map(before.changes.map((c) => [c.path, c.note]))
  const now = new Map(after.changes.map((c) => [c.path, c.note]))
  const lines = [
    ...(before.event === after.event ? [] : [`The kind of review changed from ${before.event} to ${after.event}`]),
    ...named(
      "Change request added",
      [...now.keys()].filter((p) => !old.has(p)),
    ),
    ...named(
      "Change request removed",
      [...old.keys()].filter((p) => !now.has(p)),
    ),
    ...named(
      "Change request reworded",
      [...now.keys()].filter((p) => old.has(p) && old.get(p) !== now.get(p)),
    ),
    ...named("Newly approved", added(before.approved, after.approved)),
    ...named("No longer approved", added(after.approved, before.approved)),
    ...named("Changed since your verdict", added(before.stale, after.stale)),
    ...named("Newly unseen", added(before.unseen, after.unseen)),
    ...named(
      "New possible secret",
      after.secrets.filter((s) => !before.secrets.some((o) => o.id === s.id)).map((s) => `${s.kind} in ${s.where}`),
    ),
    ...(before.total === after.total ? [] : [`Files needing a verdict: ${before.total} before, ${after.total} now`]),
  ]
  if (JSON.stringify(before.comments) !== JSON.stringify(after.comments)) lines.push("Your comments on lines changed")
  if (before.sharedContext?.body !== after.sharedContext?.body) lines.push("The context for the next reviewer changed")
  if (!lines.length && before.body !== after.body) lines.push("The review text changed")
  return lines
}

const COUNTS = ["sessions", "prompts", "briefs", "edits", "verdicts", "qa"] as const

export function describePreviewChanges(before: ContextPreview, after: ContextPreview): { changes: string[]; added: string } {
  const left = new Map<string, number>()
  for (const line of before.body.split("\n")) left.set(line, (left.get(line) ?? 0) + 1)
  const fresh = after.body.split("\n").filter((line) => {
    const n = left.get(line) ?? 0
    if (n) left.set(line, n - 1)
    return !n
  })
  const gone = [...left.values()].reduce((a, b) => a + b, 0)
  const changes = [
    ...COUNTS.filter((k) => before.counts[k] !== after.counts[k]).map(
      (k) => `${k === "qa" ? "Chat exchanges" : k[0]!.toUpperCase() + k.slice(1)}: ${before.counts[k]} before, ${after.counts[k]} now`,
    ),
    ...named("Newly trimmed", added(before.dropped, after.dropped)),
    ...named(
      "New possible secret",
      after.secrets.filter((s) => !before.secrets.some((o) => o.id === s.id)).map((s) => `${s.kind} in ${s.where}`),
    ),
    ...(before.updatesExisting === after.updatesExisting
      ? []
      : [after.updatesExisting ? "It now updates an existing comment" : "It now posts a new comment"]),
    ...(JSON.stringify(before.comments) === JSON.stringify(after.comments)
      ? []
      : [`Comments on lines: ${before.comments.length} before, ${after.comments.length} now`]),
    ...(fresh.length || gone ? [`Comment text: ${fresh.length} ${fresh.length === 1 ? "line" : "lines"} new, ${gone} gone`] : []),
  ]
  return { changes, added: fresh.join("\n") }
}

export interface HeadMoved {
  changedFiles: string[]
  newHeadSha: string | null
  /** There was nothing to compare with, so the list may be incomplete. */
  unknownFiles: boolean
}

export type ShownFile = Pick<FileRow, "path" | "diffHash">

/**
 * Guards the commit the person reviewed (§5.4). `report` is called when the PR turns out to be on
 * another one: it refreshes, works out what changed, and stays set for the life of the dialog.
 */
export function useHeadGuard(core: CoreClient, prId: string, open: boolean, shownHeadSha?: string, shownFiles?: ReadonlyArray<ShownFile>) {
  const [headMoved, setHeadMoved] = useState<HeadMoved | null>(null)
  const first = useRef<string | undefined>(undefined)
  const reported = useRef(false)
  const baseline = useRef<Promise<ReadonlyArray<ShownFile> | undefined>>(Promise.resolve(undefined))
  const shown = useRef({ shownHeadSha, shownFiles })
  shown.current = { shownHeadSha, shownFiles }

  useEffect(() => {
    if (!open) return
    setHeadMoved(null)
    first.current = undefined
    reported.current = false
    // What the core holds now is what the window shows, unless the window says it is on another commit.
    baseline.current = core.call("prs.get", { prId }).then(
      (view) => (!shown.current.shownHeadSha || view.details?.headSha === shown.current.shownHeadSha ? view.files : undefined),
      () => undefined,
    )
  }, [core, prId, open])

  /** The commit publishing must be for: the one on screen, else the first one this dialog saw. */
  const expected = useCallback((headSha: string) => shownHeadSha ?? (first.current ??= headSha), [shownHeadSha])

  const report = useCallback(
    async (newHeadSha: string | null) => {
      if (reported.current) return
      reported.current = true
      setHeadMoved({ changedFiles: [], newHeadSha, unknownFiles: false })
      const before = shown.current.shownFiles ?? (await baseline.current)
      let changedFiles: string[] = []
      let unknownFiles = !before
      try {
        const view = await core.call("prs.refresh", { prId })
        const old = new Map(before?.map((f) => [f.path, f.diffHash]))
        changedFiles = view.files.filter((f) => f.verdictStale || (before && old.get(f.path) !== f.diffHash)).map((f) => f.path)
        const now = new Set(view.files.map((f) => f.path))
        changedFiles.push(...[...old.keys()].filter((p) => !now.has(p)))
        newHeadSha = view.details?.headSha ?? newHeadSha
      } catch {
        unknownFiles = true
      }
      setHeadMoved({ changedFiles, newHeadSha, unknownFiles })
    },
    [core, prId],
  )

  return { headMoved, expected, report }
}
