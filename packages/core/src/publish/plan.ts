/** submit.plan: what publishing would do, without doing it. */
import { isPureRename, type Input, type Output, type ReviewEvent } from "@meatfirewall/shared"
import type { PublishDeps } from "./deps.ts"
import { clean } from "./format.ts"
import { scrubber, thisMachine } from "./scrub.ts"
import { redactText, type SecretFinding } from "./secrets.ts"
import { decide, snapshot, type Decision, type Snapshot } from "./snapshot.ts"

export type PlanEvent = ReviewEvent | "CONTEXT"

/** GitHub refuses approvals and change requests on your own PR. */
export function eventFor(self: boolean, d: Decision): PlanEvent {
  if (self) return d.changes.length ? "COMMENT" : "CONTEXT"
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
  return {
    event: eventFor(s.self, d),
    self: s.self,
    ready: d.ready,
    decided: d.decided,
    total: d.total,
    approved: d.approved,
    changes: d.changes,
    stale: d.stale,
    summary,
    ...reviewBody(deps, s, d, input.summary?.trim() || summary, input.keepSecrets),
    unseen: s.files.filter((f) => !f.diff && !f.verdict && !isPureRename(f.file)).map((f) => f.file.path),
    headSha: s.headSha,
  }
}
