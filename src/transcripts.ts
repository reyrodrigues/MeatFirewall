import { readFile } from "node:fs/promises"
import type { PRRecord, SessionRef, TranscriptMessage } from "./types.ts"

/**
 * Normalize a Claude Code JSONL transcript. Entries look like:
 *   {type:"user"|"assistant", message:{role, content: string | parts[]}, timestamp, ...}
 * Tool results arrive as user entries with tool_result parts; those are skipped.
 */
export async function normalizeClaudeTranscript(transcriptPath: string): Promise<TranscriptMessage[]> {
  let raw: string
  try {
    raw = await readFile(transcriptPath, "utf8")
  } catch {
    return []
  }
  const out: TranscriptMessage[] = []
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    let entry: any
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.isSidechain) continue
    const type = entry.type
    if (type !== "user" && type !== "assistant") continue
    const message = entry.message
    if (!message) continue
    const timestamp = entry.timestamp ? Date.parse(entry.timestamp) : undefined
    const content = message.content
    if (typeof content === "string") {
      if (content.trim()) out.push({ role: type, text: content.trim(), timestamp })
      continue
    }
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    const tools: string[] = []
    let onlyToolResults = true
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") {
        if (part.text.trim()) texts.push(part.text.trim())
        onlyToolResults = false
      } else if (part?.type === "tool_use") {
        tools.push(toolSummary(part.name, part.input))
        onlyToolResults = false
      } else if (part?.type !== "tool_result") {
        onlyToolResults = false
      }
    }
    if (type === "user" && onlyToolResults) continue
    if (texts.length === 0 && tools.length === 0) continue
    out.push({
      role: type,
      text: texts.join("\n\n") || (tools.length ? `(used tools: ${tools.join(", ")})` : ""),
      timestamp,
      tools: tools.length ? tools : undefined,
    })
  }
  return out
}

export function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  const detail =
    (typeof i.command === "string" && i.command.slice(0, 120)) ||
    (typeof i.CommandLine === "string" && i.CommandLine.slice(0, 120)) ||
    (typeof i.file_path === "string" && i.file_path) ||
    (typeof i.path === "string" && i.path) ||
    (typeof i.Path === "string" && i.Path) ||
    (typeof i.TargetFile === "string" && i.TargetFile) ||
    (typeof i.AbsolutePath === "string" && i.AbsolutePath) ||
    (typeof i.Role === "string" && `subagent: ${i.Role}`) ||
    (typeof i.pattern === "string" && i.pattern) ||
    (typeof i.url === "string" && i.url) ||
    (typeof i.description === "string" && i.description.slice(0, 80)) ||
    ""
  return detail ? `${name}(${detail})` : name
}

/** Normalize OpenCode V2 session messages (from ctx.session.context). */
export function normalizeOpencodeMessages(messages: readonly any[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (const msg of messages) {
    if (msg?.type === "user") {
      const text = typeof msg.text === "string" ? msg.text.trim() : ""
      if (text) out.push({ role: "user", text, timestamp: msg.time?.created })
    } else if (msg?.type === "assistant") {
      const texts: string[] = []
      const tools: string[] = []
      for (const part of msg.content ?? []) {
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) texts.push(part.text.trim())
        else if (part?.type === "tool") tools.push(toolSummary(part.name, part.state?.input))
      }
      if (texts.length === 0 && tools.length === 0) continue
      out.push({
        role: "assistant",
        text: texts.join("\n\n") || `(used tools: ${tools.join(", ")})`,
        timestamp: msg.time?.created,
        tools: tools.length ? tools : undefined,
      })
    }
  }
  return out
}

export interface SessionTranscript {
  ref: SessionRef
  messages: TranscriptMessage[]
}

/** Load every available transcript for a PR. OpenCode sessions are fetched by the caller. */
export async function loadClaudeTranscripts(pr: PRRecord): Promise<SessionTranscript[]> {
  const out: SessionTranscript[] = []
  for (const ref of pr.sessions) {
    if (ref.agent !== "claude-code" || !ref.transcriptPath) continue
    const messages = await normalizeClaudeTranscript(ref.transcriptPath)
    if (messages.length) out.push({ ref, messages })
  }
  return out
}

const DIGEST_LIMIT = 80_000

/**
 * Render transcripts into a context digest for the reviewer. When the history
 * exceeds the budget, keep the opening (intent) and the most recent work.
 */
export function buildDigest(
  transcripts: SessionTranscript[],
  /** `${agent}:${sessionId}` → number of PR files the session edited. When given, sessions with 0 are summarized only. */
  sessionHits?: Record<string, number>,
): string {
  const sections: string[] = []
  const unrelated: string[] = []
  for (const { ref, messages } of transcripts) {
    const hits = sessionHits?.[`${ref.agent}:${ref.sessionId}`] ?? 0
    if (sessionHits && hits === 0) {
      const firstAsk = messages.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").slice(0, 240)
      unrelated.push(`- ${ref.agent} ${ref.sessionId}${firstAsk ? `: "${firstAsk}"` : ""}`)
      continue
    }
    const tag = sessionHits ? `, edited ${hits} PR file${hits === 1 ? "" : "s"}` : ""
    const lines: string[] = [`### Session ${ref.sessionId} (${ref.agent}${ref.cwd ? `, cwd ${ref.cwd}` : ""}${tag})`]
    for (const m of messages) {
      const toolNote = m.tools?.length ? `\n[tools: ${m.tools.join("; ")}]` : ""
      lines.push(`**${m.role}**: ${m.text}${toolNote}`)
    }
    sections.push(lines.join("\n\n"))
  }
  if (unrelated.length) {
    sections.push(
      `### Other sessions from the same project (no edits to PR files; may contain planning or discussion)\n${unrelated.join("\n")}`,
    )
  }
  let digest = sections.join("\n\n---\n\n")
  if (digest.length > DIGEST_LIMIT) {
    const head = Math.floor(DIGEST_LIMIT * 0.3)
    const tail = DIGEST_LIMIT - head - 200
    digest =
      digest.slice(0, head) +
      `\n\n[... ${digest.length - DIGEST_LIMIT} characters of middle history omitted; ask the reviewer to request specifics if needed ...]\n\n` +
      digest.slice(-tail)
  }
  return digest
}