import { homedir } from "node:os"
import type { PRRecord, TranscriptMessage } from "@meatfirewall/shared"
import type { SessionTranscript } from "../ports.ts"
import { mapConcurrent } from "../server/async.ts"
import { readTranscriptFile, safeTranscriptPath } from "./paths.ts"

/**
 * Normalize a Claude Code JSONL transcript. Entries look like:
 *   {type:"user"|"assistant", message:{role, content: string | parts[]}, timestamp, ...}
 * Tool results arrive as user entries with tool_result parts; those are skipped.
 */
export async function normalizeClaudeTranscript(transcriptPath: string): Promise<TranscriptMessage[]> {
  const raw = await readTranscriptFile(transcriptPath)
  if (raw === undefined) return []
  const out: TranscriptMessage[] = []
  const pendingTools = new Set<string>()
  const seenUserParents = new Set<string>()
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!entry || typeof entry !== "object") continue
    const rec = entry as Record<string, unknown>
    if (rec.isSidechain) continue
    const type = rec.type
    if (type !== "user" && type !== "assistant") continue
    const message = rec.message
    if (!message || typeof message !== "object") continue
    const msgRec = message as Record<string, unknown>
    const parsedTs = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : undefined
    const timestamp = parsedTs !== undefined && !Number.isNaN(parsedTs) ? parsedTs : undefined
    const parentUuid = typeof rec.parentUuid === "string" && rec.parentUuid ? rec.parentUuid : undefined
    const content = msgRec.content
    if (typeof content === "string") {
      if (type === "user") {
        // Reject user text injected while a tool call is still in flight or reusing a sibling's parentUuid.
        if (pendingTools.size > 0) continue
        if (parentUuid && seenUserParents.has(parentUuid)) continue
        if (parentUuid) seenUserParents.add(parentUuid)
      }
      if (content.trim()) out.push({ role: type, text: content.trim(), timestamp })
      continue
    }
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    const tools: string[] = []
    let onlyToolResults = true
    let hasToolResult = false
    for (const part of content) {
      if (!part || typeof part !== "object") {
        onlyToolResults = false
        continue
      }
      const p = part as Record<string, unknown>
      if (p.type === "text" && typeof p.text === "string") {
        if (p.text.trim()) texts.push(p.text.trim())
        onlyToolResults = false
      } else if (p.type === "tool_use") {
        if (typeof p.id === "string" && p.id) pendingTools.add(p.id)
        tools.push(toolSummary(String(p.name ?? ""), p.input))
        onlyToolResults = false
      } else if (p.type === "tool_result") {
        hasToolResult = true
        if (typeof p.tool_use_id === "string" && pendingTools.has(p.tool_use_id)) pendingTools.delete(p.tool_use_id)
      } else {
        onlyToolResults = false
      }
    }
    if (type === "user" && onlyToolResults) continue
    if (type === "user" && texts.length > 0) {
      // Reject user text injected while tools remain open or piggybacked onto a tool_result entry.
      if (pendingTools.size > 0 || hasToolResult) continue
      if (parentUuid && seenUserParents.has(parentUuid)) continue
      if (parentUuid) seenUserParents.add(parentUuid)
    }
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
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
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

/**
 * Normalize OpenCode V2 session messages (from `opencode session export`).
 * Unrecognized or malformed entries (such as compaction, synthetic, idle,
 * model-switched, or system records) are skipped gracefully.
 */
export function normalizeOpencodeMessages(messages: readonly unknown[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const msg = raw as Record<string, unknown>
    const time = msg.time && typeof msg.time === "object" ? (msg.time as Record<string, unknown>) : undefined
    const timestamp = typeof time?.created === "number" ? time.created : undefined

    if (msg.type === "user") {
      const text = typeof msg.text === "string" ? msg.text.trim() : ""
      if (text) out.push({ role: "user", text, timestamp })
    } else if (msg.type === "assistant") {
      const texts: string[] = []
      const tools: string[] = []
      const parts = Array.isArray(msg.content) ? msg.content : []
      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object") continue
        const part = rawPart as Record<string, unknown>
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          texts.push(part.text.trim())
        } else if (part.type === "tool") {
          const state = part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : undefined
          tools.push(toolSummary(String(part.name ?? ""), state?.input))
        }
      }
      if (texts.length === 0 && tools.length === 0) continue
      out.push({
        role: "assistant",
        text: texts.join("\n\n") || `(used tools: ${tools.join(", ")})`,
        timestamp,
        tools: tools.length ? tools : undefined,
      })
    }
  }
  return out
}

/** Load every Claude Code transcript attached to a PR. */
export async function loadClaudeTranscripts(pr: PRRecord, homeDir = homedir()): Promise<SessionTranscript[]> {
  const refs = pr.sessions.filter((ref) => ref.agent === "claude-code" && ref.transcriptPath)
  const loaded = await mapConcurrent(refs, 6, async (ref) => {
    const safe = safeTranscriptPath("claude-code", ref.transcriptPath, homeDir, { mustExist: true, sessionId: ref.sessionId })
    if (!safe) return undefined
    const messages = await normalizeClaudeTranscript(safe)
    return messages.length ? { ref, messages } : undefined
  })
  return loaded.filter((t): t is SessionTranscript => t !== undefined)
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
      const firstAsk = messages
        .find((m) => m.role === "user")
        ?.text.replace(/\s+/g, " ")
        .slice(0, 240)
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
