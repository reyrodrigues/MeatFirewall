/** submit.plan: what publishing would do, without doing it. */
import { createHash } from "node:crypto"
import {
  codeHostOf,
  diffLines,
  fileLines,
  lineName,
  nearestLine,
  placeRange,
  type DiffLine,
  type Input,
  type LineComment,
  type Output,
  type ReviewEvent,
  type SubmitPlan,
} from "@meatfirewall/shared"
import { defuseQuickActions } from "../gitlab/quickactions.ts"
import type { PublishDeps } from "./deps.ts"
import { clean } from "./format.ts"
import { aboutLines, suggestionsAsDiff, suggestionsForGitLab } from "./outside.ts"
import { scrubber, thisMachine } from "./scrub.ts"
import { sharedContext } from "./shared.ts"
import { redactText, type SecretFinding } from "./secrets.ts"
import { decide, snapshot, type Decision, type Snapshot } from "./snapshot.ts"

export type PlanEvent = ReviewEvent | "CONTEXT"

export const unseenFiles = (s: Snapshot): string[] => s.files.filter((f) => !f.diff && !f.verdict).map((f) => f.file.path)

/** Everything a plan shows and a review sends. A self-review's CONTEXT can only be posted as a comment. */
export function planHash(
  s: Snapshot,
  d: Decision,
  shown: {
    event: PlanEvent
    body: string
    headSha: string
    keepSecrets?: readonly string[]
    comments: readonly PlannedComment[]
    sharedContext?: string
  },
): string {
  const event = shown.event === "CONTEXT" ? "COMMENT" : shown.event
  const all = [
    event,
    shown.body.trim(),
    summaryLine(d),
    shown.headSha,
    [...(shown.keepSecrets ?? [])].sort(),
    d.approved,
    d.changes,
    d.stale,
    unseenFiles(s),
    d.total,
    shown.comments,
    shown.sharedContext ?? "",
  ]
  return createHash("sha256").update(JSON.stringify(all)).digest("hex")
}

export type PlannedComment = SubmitPlan["comments"][number]

/** The lines a comment is on now, or was on when it was written. */
export const lineSpan = (
  at: readonly DiffLine[] | undefined,
  c: Pick<LineComment, "line" | "startLine">,
): Pick<LineComment, "line" | "startLine"> =>
  at && at.length > 1
    ? { line: at.at(-1)!.line, startLine: at[0]!.line }
    : { line: at?.[0]?.line ?? c.line, ...(!at && c.startLine ? { startLine: c.startLine } : {}) }

/** Comments not posted yet, on the lines they belong to now and as they would be posted. */
export async function plannedComments(
  deps: PublishDeps,
  s: Snapshot,
  keep?: readonly string[],
): Promise<{ comments: PlannedComment[]; secrets: SecretFinding[] }> {
  const gitlab = codeHostOf(s.pr.url).kind === "gitlab"
  const scrub = scrubFor(deps, s)
  // As GitLab will have it, so that a comment that is there already is recognised.
  const posted = (text: string) => (gitlab ? defuseQuickActions(scrub(text)) : scrub(text))
  const lines = new Map(s.files.map((f) => [f.file.path, diffLines(f.diff ?? "")]))
  const unsent = deps.store.listLineComments(s.pr.id).filter((c) => !c.sentAt)
  // Only files with a comment that is on no line of the diff are read, each once.
  const outside = new Set(
    unsent.filter((c) => c.side === "new" && lines.get(c.path)?.length && !placeRange(lines.get(c.path)!, c)).map((c) => c.path),
  )
  const whole = new Map(
    await Promise.all(
      [...outside].map(async (path) => {
        const text = await deps.github.readFileAt(s.pr, s.headSha, path).catch(() => undefined)
        return [path, text === undefined ? null : fileLines(text, lines.get(path)!)] as const
      }),
    ),
  )
  const secrets: SecretFinding[] = []
  const comments = unsent.map((c): PlannedComment => {
    const diff = lines.get(c.path) ?? []
    const at = placeRange(diff, c)
    const there = at || c.side === "old" ? undefined : placeRange(whole.get(c.path) ?? [], c)
    const through = there && nearestLine(diff, lineSpan(there, c))
    const written = clean(c.body)
    const said =
      there && through
        ? suggestionsAsDiff(written, there.map((l) => l.text).join("\n"))
        : gitlab && at
          ? suggestionsForGitLab(written, at.length - 1)
          : written
    const { text, findings } = redactText(said, `comment on ${c.path}`, new Set(keep))
    secrets.push(...findings)
    if (there && through) {
      const about = lineSpan(there, c)
      const body = `${aboutLines({ path: c.path, ...about }, s.pr.url, s.headSha)}\n\n${posted(text)}`.slice(0, 60_000)
      return { id: c.id, path: c.path, side: "new", line: through.line, body, placed: true, about }
    }
    return {
      id: c.id,
      path: c.path,
      side: c.side,
      ...lineSpan(at, c),
      body: posted(text).slice(0, 60_000),
      placed: at !== undefined,
    }
  })
  return { comments, secrets }
}

/** An author publishes the context their colleagues start from, whatever they flagged on the way: they are not the one who approves. */
export function eventFor(self: boolean, d: Decision): PlanEvent {
  if (self) return "CONTEXT"
  return d.changes.length ? "REQUEST_CHANGES" : "APPROVE"
}

const code = (path: string) => (path.includes("`") ? `\`\` ${path} \`\`` : `\`${path}\``)

export function summaryLine(d: Decision): string {
  const glanced = d.lowTouch - d.skipped
  // Whoever reads the review must not take these for reviewed.
  const left = d.skipped
    ? `; ${d.skipped} file${d.skipped === 1 ? "" : "s"} left out, where the reviewer model found nothing to review`
    : ""
  return `Reviewed ${d.decided} of ${d.total} file${d.total === 1 ? "" : "s"} (${d.approved.length} approved${d.changes.length ? `, ${d.changes.length} with changes requested` : ""})${glanced ? `; ${glanced} low-touch file${glanced === 1 ? "" : "s"} glanced over` : ""}${left}.`
}

export const scrubFor = (deps: PublishDeps, s: Snapshot): ((text: string) => string) =>
  scrubber(
    deps.machine ?? thisMachine(),
    [s.pr.directory ?? "", ...s.pr.sessions.map((r) => r.cwd ?? "")],
    [s.viewer, s.pr.owner, s.pr.repo, s.details.author],
  )

/** The review body as it would be posted: no local paths, no account name, secrets replaced. */
export function reviewBody(
  deps: PublishDeps,
  s: Snapshot,
  d: Decision,
  head: string,
  keep?: readonly string[],
  comments: readonly PlannedComment[] = [],
): { body: string; secrets: SecretFinding[] } {
  const lines: string[] = []
  if (d.changes.length) {
    lines.push("Changes requested:", "")
    for (const c of d.changes) lines.push(`- ${code(c.path.replace(/[\r\n]+/g, " "))}: ${c.note.replace(/\r?\n/g, "\n  ")}`)
    lines.push("")
  }
  const loose = comments.filter((c) => !c.placed)
  if (loose.length) {
    lines.push("Comments on lines:", "")
    for (const c of loose) lines.push(`- ${code(c.path.replace(/[\r\n]+/g, " "))}, ${lineName(c)}: ${c.body.replace(/\r?\n/g, "\n  ")}`)
    lines.push("")
  }
  lines.push(head)
  const body = clean(lines.join("\n").trim()).replace(/<!--(\s*meatfirewall)/gi, "&lt;!--$1")
  const { text, findings } = redactText(body, "review body", new Set(keep))
  const redacted = scrubFor(deps, s)(text)
  return {
    body: redacted.length > 64_000 ? `${redacted.slice(0, 64_000)}\n\n[Cut to fit ${codeHostOf(s.pr.url).name}'s limit]` : redacted,
    secrets: findings,
  }
}

export async function plan(deps: PublishDeps, input: Input<"submit.plan">): Promise<Output<"submit.plan">> {
  const s = await snapshot(deps, input.prId)
  const d = decide(s)
  const summary = summaryLine(d)
  const event = eventFor(s.self, d)
  // An author's comments go with their context instead.
  const { comments, secrets } = s.self ? { comments: [], secrets: [] } : await plannedComments(deps, s, input.keepSecrets)
  const shared = await sharedContext(deps, s, input.keepSecrets)
  const review = reviewBody(deps, s, d, input.summary?.trim() || summary, input.keepSecrets, comments)
  return {
    event,
    self: s.self,
    ready: d.ready,
    decided: d.decided,
    total: d.total,
    approved: d.approved,
    changes: d.changes,
    stale: d.stale,
    summary,
    ...review,
    secrets: [...new Map([...review.secrets, ...secrets, ...(shared?.secrets ?? [])].map((f) => [f.id, f])).values()],
    comments,
    sharedContext: shared ? { body: shared.body } : null,
    unseen: unseenFiles(s),
    headSha: s.headSha,
    planHash: planHash(s, d, {
      event,
      body: review.body,
      headSha: s.headSha,
      keepSecrets: input.keepSecrets,
      comments,
      sharedContext: shared?.body,
    }),
  }
}
