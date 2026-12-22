import type { FileTouch, SessionRef } from "@meatfirewall/shared"
import type { Logger, ToolRunner } from "../ports.ts"
import { isSafeSessionId } from "./paths.ts"
import { CACHE_VERSION, PROMPT_MAX, RATIONALE_MAX, cachedClip, touchesFromTool, type TouchStore } from "./touches.ts"

/**
 * OpenCode session reader backed by the `opencode` CLI (`opencode session export`
 * and `opencode session list`), replacing the legacy plugin runtime (`ctx.session.*`).
 *
 * Uses `--standalone` so reads work even when the OpenCode Desktop background
 * service is closed. Malformed or unrecognized entries are skipped gracefully.
 */

export interface OpencodeSessionInfo {
  id?: string
  title?: string
  projectID?: string
  time?: {
    created?: number
    updated?: number
  }
}

export interface OpencodeExport {
  info?: OpencodeSessionInfo
  messages: unknown[]
}

export interface OpencodeListEntry {
  id: string
  title?: string
  updated?: number
  created?: number
  projectId?: string
  directory?: string
}

/**
 * Parse raw JSON output from `opencode session export`.
 * Accepts `{ info, messages }` or a bare array of messages; returns undefined on
 * invalid JSON or unrecognized top-level shapes.
 */
export function parseOpencodeExport(raw: string): OpencodeExport | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (Array.isArray(parsed)) return { messages: parsed }
  if (!parsed || typeof parsed !== "object") return undefined
  const rec = parsed as Record<string, unknown>
  if (!Array.isArray(rec.messages)) return undefined
  let info: OpencodeSessionInfo | undefined
  if (rec.info && typeof rec.info === "object") {
    const rawInfo = rec.info as Record<string, unknown>
    const rawTime = rawInfo.time && typeof rawInfo.time === "object" ? (rawInfo.time as Record<string, unknown>) : undefined
    info = {
      id: typeof rawInfo.id === "string" ? rawInfo.id : undefined,
      title: typeof rawInfo.title === "string" ? rawInfo.title : undefined,
      projectID: typeof rawInfo.projectID === "string" ? rawInfo.projectID : undefined,
      time: rawTime
        ? {
            created: typeof rawTime.created === "number" ? rawTime.created : undefined,
            updated: typeof rawTime.updated === "number" ? rawTime.updated : undefined,
          }
        : undefined,
    }
  }
  return { info, messages: rec.messages }
}

/** Parse raw JSON output from `opencode session list --format json`. */
export function parseOpencodeList(raw: string): OpencodeListEntry[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: OpencodeListEntry[] = []
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== "string" || !isSafeSessionId(rec.id)) continue
    const time = rec.time && typeof rec.time === "object" ? (rec.time as Record<string, unknown>) : undefined
    const updated = typeof rec.updated === "number" ? rec.updated : typeof time?.updated === "number" ? time.updated : undefined
    const created = typeof rec.created === "number" ? rec.created : typeof time?.created === "number" ? time.created : undefined
    out.push({
      id: rec.id,
      title: typeof rec.title === "string" ? rec.title : undefined,
      updated,
      created,
      projectId: typeof rec.projectId === "string" ? rec.projectId : typeof rec.projectID === "string" ? rec.projectID : undefined,
      directory: typeof rec.directory === "string" ? rec.directory : undefined,
    })
  }
  return out
}

/** Export one OpenCode session via `opencode session export --standalone <id>`. */
export async function exportOpencodeSession(
  tools: ToolRunner,
  sessionId: string,
  logger?: Logger,
): Promise<OpencodeExport | undefined> {
  if (!isSafeSessionId(sessionId)) return undefined
  try {
    const { stdout } = await tools.run("opencode", ["session", "export", "--standalone", sessionId], {
      timeoutMs: 30_000,
      maxBytes: 64 * 1024 * 1024,
    })
    return parseOpencodeExport(stdout)
  } catch (err) {
    logger?.warn("opencode session export failed", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/** List OpenCode sessions for a project directory via `opencode session list`. */
export async function listOpencodeSessions(
  tools: ToolRunner,
  cwd: string,
  limit = 50,
  logger?: Logger,
): Promise<OpencodeListEntry[]> {
  try {
    const { stdout } = await tools.run(
      "opencode",
      ["session", "list", "--standalone", "--format", "json", "--max-count", String(limit)],
      { cwd, timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024 },
    )
    return parseOpencodeList(stdout)
  } catch (err) {
    logger?.warn("opencode session list failed", {
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

/**
 * Extract file touches from OpenCode V2 session messages (from `opencode session export`).
 * Failed tool calls (`state.status === "error"`) and unrecognized entries are skipped.
 */
export function opencodeTouches(messages: readonly unknown[], subagent?: string): FileTouch[] {
  const out: FileTouch[] = []
  const prompt = cachedClip(PROMPT_MAX)
  const rationale = cachedClip(RATIONALE_MAX)
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue
    const msg = raw as Record<string, unknown>
    if (msg.type === "user") {
      const text = typeof msg.text === "string" ? msg.text.trim() : ""
      if (text) {
        prompt.set(text)
        rationale.set(undefined)
      }
      continue
    }
    if (msg.type !== "assistant") continue
    const msgTime = msg.time && typeof msg.time === "object" ? (msg.time as Record<string, unknown>) : undefined
    const msgCreated = typeof msgTime?.created === "number" ? msgTime.created : undefined
    const parts = Array.isArray(msg.content) ? msg.content : []
    for (const rawPart of parts) {
      if (!rawPart || typeof rawPart !== "object") continue
      const part = rawPart as Record<string, unknown>
      if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        rationale.set(part.text)
      } else if (part.type === "tool") {
        const state = part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : undefined
        if (state?.status === "error") continue
        const partTime = part.time && typeof part.time === "object" ? (part.time as Record<string, unknown>) : undefined
        const timestamp = typeof partTime?.created === "number" ? partTime.created : msgCreated
        out.push(
          ...touchesFromTool(String(part.name ?? ""), state?.input, {
            timestamp,
            subagent,
            prompt: prompt.get(),
            rationale: rationale.get(),
          }),
        )
      }
    }
  }
  return out
}

/**
 * Cached OpenCode extraction backed by Store. `signature` should change when the
 * session does (e.g. its `info.time.updated`); `load` runs only on a cache miss.
 */
export async function opencodeTouchesCached(
  ref: SessionRef,
  signature: string | undefined,
  load: () => Promise<readonly unknown[]>,
  store?: TouchStore,
): Promise<FileTouch[]> {
  const sig = signature ? `v${CACHE_VERSION}|${signature}` : undefined
  if (sig && store) {
    const cached = store.getTouches(ref)
    if (cached && cached.sig === sig) return cached.touches
  }
  const touches = opencodeTouches(await load())
  if (sig && store) {
    try {
      store.putTouches(ref, { sig, touches })
    } catch {
      /* cache write failure is non-fatal */
    }
  }
  return touches
}
