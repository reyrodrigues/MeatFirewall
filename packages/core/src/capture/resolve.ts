/** Finding the PR a `gh pr create` or `glab mr create` produced: its output, else the transcript, else what the tool says about the branch. */
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs"
import type { ToolRunner } from "../ports.ts"
import { antigravityTranscript as findAntigravityTranscript } from "../sessions/antigravity.ts"
import { safeTranscriptPath } from "../sessions/paths.ts"
import { extractPRUrl, parseStrictPRUrl, prCreateSegments } from "./detect.ts"
import type { CaptureEvent } from "./events.ts"

type PRCommand = Extract<CaptureEvent, { kind: "pr-command" }>

const TRANSCRIPT_TAIL = 4 * 1024 * 1024
/** How far past the tool call to look for its result. */
const RESULT_STEPS = 5

/** The conversation transcript: the payload's path inside brain/ when valid, else Antigravity's brain/ layout. */
export function antigravityTranscript(userHome: string, sessionId: string, given?: string): string | undefined {
  return findAntigravityTranscript(sessionId, given, userHome) ?? safeTranscriptPath("antigravity", given, userHome)
}

function readTail(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return ""
    const length = Math.min(stat.size, TRANSCRIPT_TAIL)
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, stat.size - length)
    return buffer.toString("utf8", 0, read)
  } finally {
    closeSync(fd)
  }
}

/** Only steps at or just after this tool call count, so URLs mentioned elsewhere are ignored. */
function fromTranscript(file: string, fromStep: number): string | undefined {
  if (!file.endsWith(".jsonl")) return undefined
  try {
    for (const line of readTail(file).split("\n")) {
      let entry: { step_index?: unknown; content?: unknown }
      try {
        entry = JSON.parse(line)
      } catch {
        continue
      }
      const step = Number(entry?.step_index)
      if (!(step >= fromStep && step <= fromStep + RESULT_STEPS)) continue
      const url = extractPRUrl(String(entry.content ?? ""))
      if (url) return url
    }
  } catch {
    /* missing or not flushed yet */
  }
  return undefined
}

const usesGlab = (command: string) => prCreateSegments(command).some((s) => /\bglab\s+mr\b/.test(s))

/** `--head x` / `-H x`, and with glab `--source-branch x` / `-s x`: the PR was opened for that branch, not the checked-out one. */
export function headFlag(command: string): string | undefined {
  const flag = usesGlab(command) ? /(?:\s--source-branch|\s-s)(?:\s+|=)["']?([^\s"']+)/ : /(?:\s--head|\s-H)(?:\s+|=)["']?([^\s"']+)/
  const head = prCreateSegments(command).join("\n").match(flag)?.[1]
  return head && !head.startsWith("-") ? head : undefined
}

/**
 * `none` means there is nothing to resolve (a help or dry run); `retry` means the PR may
 * still turn up, for example after `--web` or while its host is unreachable.
 */
export async function resolvePRUrl(
  event: PRCommand,
  deps: { tools?: ToolRunner; userHome: string; signal?: AbortSignal },
): Promise<{ url: string } | "none" | "retry"> {
  const printed = extractPRUrl(event.output)
  if (printed) return { url: printed }
  if (prCreateSegments(event.command).every((s) => /\s--(help|dry-run)\b/.test(s))) return "none"

  if (event.agent === "antigravity" && event.ref && event.stepIdx !== undefined) {
    const file = antigravityTranscript(deps.userHome, event.ref.sessionId, event.ref.transcriptPath)
    const url = file ? fromTranscript(file, event.stepIdx) : undefined
    if (url) return { url }
  }

  if (event.cwd && deps.tools && existsSync(event.cwd)) {
    const branch = headFlag(event.command) ?? (event.branch?.startsWith("-") ? undefined : event.branch)
    try {
      const glab = usesGlab(event.command)
      const args = glab
        ? ["mr", "view", ...(branch ? [branch] : []), "--output", "json", "--jq", ".web_url"]
        : ["pr", "view", ...(branch ? [branch] : []), "--json", "url", "--jq", ".url"]
      const { stdout } = await deps.tools.run(glab ? "glab" : "gh", args, {
        cwd: event.cwd,
        timeoutMs: 15_000,
        maxBytes: 64 * 1024,
        signal: deps.signal,
      })
      const url = parseStrictPRUrl(stdout.trim())?.url
      if (url) return { url }
    } catch {
      /* no PR for this branch yet, the tool missing, or offline */
    }
  }
  return "retry"
}
