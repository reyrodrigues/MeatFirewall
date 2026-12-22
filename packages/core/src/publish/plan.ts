/** submit.plan: what publishing would do, without doing it. */
import { createHash } from "node:crypto"
import type { Input, Output, ReviewEvent } from "@meatfirewall/shared"
import type { PublishDeps } from "./deps.ts"
import { clean } from "./format.ts"
import { scrubber, thisMachine } from "./scrub.ts"
import { redactText, type SecretFinding } from "./secrets.ts"
import { decide, snapshot, type Decision, type Snapshot } from "./snapshot.ts"

export type PlanEvent = ReviewEvent | "CONTEXT"

export const unseenFiles = (s: Snapshot): string[] => s.files.filter((f) => !f.diff && !f.verdict).map((f) => f.file.path)

/** Everything a plan shows and a review sends. A self-review's CONTEXT can only be posted as a comment. */
export function planHash(s: Snapshot, d: Decision, shown: { event: PlanEvent; body: string; headSha: string; keepSecrets?: readonly string[] }): string {
  const event = shown.event === "CONTEXT" ? "COMMENT" : shown.event
  const all = [event, shown.body.trim(), summaryLine(d), shown.headSha, [...(shown.keepSecrets ?? [])].sort(), d.approved, d.changes, d.stale, unseenFiles(s), d.total]
  return createHash("sha256").update(JSON.stringify(all)).digest("hex")
}

/** An author publishes the context their colleagues start from, whatever they flagged on the way: they are not the one who approves. */
export function eventFor(self: boolean, d: Decision): PlanEvent {
  if (self) return "CONTEXT"
  return d.changes.length ? "REQUEST_CHANGES" : "APPROVE"
}

const code = (path: string) => (path.includes("`") ? `\`\` ${path} \`\`` : `\`${path}\``)

export function summaryLine(d: Decision): string {
  return `Reviewed ${d.decided} of ${d.total} file${d.total === 1 ? "" : "s"} (${d.approved.length} approved${d.changes.length ? `, ${d.changes.length} with changes requested` : ""})${d.lowTouch ? `; ${d.lowTouch} low-touch file${d.lowTouch === 1 ? "" : "s"} glanced over` : ""}.`
}

export const scrubFor = (deps: PublishDeps, s: Snapshot): ((text: string) => string) =>
  scrubber(deps.machine ?? thisMachine(), [s.pr.directory ?? "", ...s.pr.sessions.map((r) => r.cwd ?? "")], [s.viewer, s.pr.owner, s.pr.repo, s.details.author])

/** The review body as it would be posted: no local paths, no account name, secrets replaced. */
export function reviewBody(deps: PublishDeps, s: Snapshot, d: Decision, head: string, keep?: readonly string[]): { body: string; secrets: SecretFinding[] } {
  const lines: string[] = []
  if (d.changes.length) {
    lines.push("Changes requested:", "")
    for (const c of d.changes) lines.push(`- ${code(c.path.replace(/[\r\n]+/g, " "))}: ${c.note.replace(/\r?\n/g, "\n  ")}`)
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
  const review = reviewBody(deps, s, d, input.summary?.trim() || summary, input.keepSecrets)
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
    unseen: unseenFiles(s),
    headSha: s.headSha,
    planHash: planHash(s, d, { event, body: review.body, headSha: s.headSha, keepSecrets: input.keepSecrets }),
  }
}
