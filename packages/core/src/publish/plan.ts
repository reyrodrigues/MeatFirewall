/** submit.plan: what publishing would do, without doing it. */
import { createHash } from "node:crypto"
import { codeHostOf, diffLines, placeComment, type Input, type Output, type ReviewEvent, type SubmitPlan } from "@meatfirewall/shared"
import type { PublishDeps } from "./deps.ts"
import { clean } from "./format.ts"
import { scrubber, thisMachine } from "./scrub.ts"
import { sharedContext } from "./shared.ts"
import { redactText, type SecretFinding } from "./secrets.ts"
import { decide, snapshot, type Decision, type Snapshot } from "./snapshot.ts"

export type PlanEvent = ReviewEvent | "CONTEXT"

export const unseenFiles = (s: Snapshot): string[] => s.files.filter((f) => !f.diff && !f.verdict).map((f) => f.file.path)

/** Everything a plan shows and a review sends. A self-review's CONTEXT can only be posted as a comment. */
export function planHash(s: Snapshot, d: Decision, shown: { event: PlanEvent; body: string; headSha: string; keepSecrets?: readonly string[]; comments: readonly PlannedComment[]; sharedContext?: string }): string {
  const event = shown.event === "CONTEXT" ? "COMMENT" : shown.event
  const all = [event, shown.body.trim(), summaryLine(d), shown.headSha, [...(shown.keepSecrets ?? [])].sort(), d.approved, d.changes, d.stale, unseenFiles(s), d.total, shown.comments, shown.sharedContext ?? ""]
  return createHash("sha256").update(JSON.stringify(all)).digest("hex")
}

export type PlannedComment = SubmitPlan["comments"][number]

/** Comments not posted yet, on the lines they belong to now and as they would be posted. */
export function plannedComments(deps: PublishDeps, s: Snapshot, keep?: readonly string[]): { comments: PlannedComment[]; secrets: SecretFinding[] } {
  // GitLab takes comments on lines one request at a time, so half of them could arrive. There they go in the one note.
  const onLines = codeHostOf(s.pr.url).kind === "github"
  const scrub = scrubFor(deps, s)
  const lines = new Map(s.files.map((f) => [f.file.path, f.diff]))
  const secrets: SecretFinding[] = []
  const comments = deps.store.listLineComments(s.pr.id).filter((c) => !c.sentAt).map((c): PlannedComment => {
    const at = placeComment(diffLines(lines.get(c.path) ?? ""), c)
    const { text, findings } = redactText(clean(c.body), `comment on ${c.path}`, new Set(keep))
    secrets.push(...findings)
    return { id: c.id, path: c.path, side: c.side, line: at?.line ?? c.line, body: scrub(text).slice(0, 60_000), placed: onLines && at !== undefined }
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
  const left = d.skipped ? `; ${d.skipped} file${d.skipped === 1 ? "" : "s"} left out, where the reviewer model found nothing to review` : ""
  return `Reviewed ${d.decided} of ${d.total} file${d.total === 1 ? "" : "s"} (${d.approved.length} approved${d.changes.length ? `, ${d.changes.length} with changes requested` : ""})${glanced ? `; ${glanced} low-touch file${glanced === 1 ? "" : "s"} glanced over` : ""}${left}.`
}

export const scrubFor = (deps: PublishDeps, s: Snapshot): ((text: string) => string) =>
  scrubber(deps.machine ?? thisMachine(), [s.pr.directory ?? "", ...s.pr.sessions.map((r) => r.cwd ?? "")], [s.viewer, s.pr.owner, s.pr.repo, s.details.author])

/** The review body as it would be posted: no local paths, no account name, secrets replaced. */
export function reviewBody(deps: PublishDeps, s: Snapshot, d: Decision, head: string, keep?: readonly string[], comments: readonly PlannedComment[] = []): { body: string; secrets: SecretFinding[] } {
  const lines: string[] = []
  if (d.changes.length) {
    lines.push("Changes requested:", "")
    for (const c of d.changes) lines.push(`- ${code(c.path.replace(/[\r\n]+/g, " "))}: ${c.note.replace(/\r?\n/g, "\n  ")}`)
    lines.push("")
  }
  const loose = comments.filter((c) => !c.placed)
  if (loose.length) {
    lines.push("Comments on lines:", "")
    for (const c of loose) lines.push(`- ${code(c.path.replace(/[\r\n]+/g, " "))}, ${c.side === "old" ? "removed line" : "line"} ${c.line}: ${c.body.replace(/\r?\n/g, "\n  ")}`)
    lines.push("")
  }
  lines.push(head)
  const body = clean(lines.join("\n").trim()).replace(/<!--(\s*meatfirewall)/gi, "&lt;!--$1")
  const { text, findings } = redactText(body, "review body", new Set(keep))
  const redacted = scrubFor(deps, s)(text)
  return { body: redacted.length > 64_000 ? `${redacted.slice(0, 64_000)}\n\n[Cut to fit GitHub's limit]` : redacted, secrets: findings }
}

export async function plan(deps: PublishDeps, input: Input<"submit.plan">): Promise<Output<"submit.plan">> {
  const s = await snapshot(deps, input.prId)
  const d = decide(s)
  const summary = summaryLine(d)
  const event = eventFor(s.self, d)
  // An author's comments go with their context instead.
  const { comments, secrets } = s.self ? { comments: [], secrets: [] } : plannedComments(deps, s, input.keepSecrets)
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
    planHash: planHash(s, d, { event, body: review.body, headSha: s.headSha, keepSecrets: input.keepSecrets, comments, sharedContext: shared?.body }),
  }
}
