/** Turns one inbox file, which is untrusted, into something the inbox can act on. */
import path from "node:path"
import { z } from "zod"
import type { AgentKind, SessionRef } from "@meatfirewall/shared"
import { isPRCreateCommand } from "./detect.ts"

export class BadEvent extends Error {}

export const SESSION_MAX_AGE_MS = 14 * 24 * 3600 * 1000
/** Longer commands than this are not scanned. */
const MAX_COMMAND = 1024 * 1024

/** Session ids end up in file paths downstream, so their alphabet is narrow. */
const safeId = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/)
const agent = z.enum(["claude-code", "opencode", "antigravity", "manual"])
/** Kept only when usable: a bad path is dropped rather than failing the event. */
const absPath = z
  .unknown()
  .optional()
  .transform((v) => (typeof v === "string" && v.length <= 4096 && !v.includes("\0") && path.isAbsolute(v) ? v : undefined))
const optionalText = z.unknown().optional().transform((v) => (typeof v === "string" && v && v.length <= 512 ? v : undefined))
const time = z.unknown().optional().transform((v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined))

const envelope = z.object({
  mf: z.literal(1),
  agent: z.enum(["claude-code", "opencode", "antigravity"]),
  at: time,
  cwd: absPath,
  branch: optionalText,
  payload: z.record(z.string(), z.unknown()),
})

/** Claude Code's hook stdin; the OpenCode shim writes the same shape. */
const claudePayload = z.object({
  hook_event_name: z.string().max(64),
  session_id: safeId.optional(),
  transcript_path: absPath,
  cwd: absPath,
  tool_name: z.string().max(200).optional(),
  tool_input: z.unknown().optional(),
  tool_response: z.unknown().optional(),
  related_sessions: z.array(z.object({ id: safeId, updatedAt: z.number() })).max(100).optional(),
  mf_test: safeId.optional(),
})

const antigravityPayload = z.object({
  hookEventName: z.string().max(64),
  conversationId: safeId.optional(),
  transcriptPath: absPath,
  cwd: absPath,
  workspacePaths: z.array(z.unknown()).optional(),
  toolCall: z.object({ name: z.string().max(200), args: z.record(z.string(), z.unknown()).optional() }).optional(),
  stepIdx: z.union([z.number(), z.string()]).optional(),
  error: z.unknown().optional(),
})

const sessionRecord = z.object({ agent, sessionId: safeId, transcriptPath: absPath, cwd: absPath, recordedAt: time })
/** The intake server's /hook/generic body. */
const genericPayload = z.object({ url: z.string().max(400), agent: agent.optional(), directory: absPath, sessionId: safeId.optional(), transcriptPath: absPath })
/** A PR record as today's hook scripts write it. */
const prRecordPayload = z.object({ url: z.string().max(400), agent: agent.optional(), directory: absPath, createdAt: time, sessions: z.array(sessionRecord).max(500) })

export type CaptureEvent =
  | { kind: "ignore" }
  | { kind: "test"; nonce: string }
  | { kind: "session"; ref: SessionRef }
  | {
      kind: "pr-command"
      agent: AgentKind
      at: number
      ref?: SessionRef
      related: SessionRef[]
      cwd?: string
      branch?: string
      command: string
      output: string
      stepIdx?: number
    }
  | { kind: "pr-url"; agent: AgentKind; at: number; url: string; directory?: string; sessions: SessionRef[] }

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  // Field names only: the reason is logged, and values may be private.
  throw new BadEvent(`invalid event at ${issue?.path.map(String).join(".") || "root"}`)
}

/** Drops keys whose value is undefined, so stored records stay plain JSON. */
const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

/** Tool args arrive as JSON-encoded strings in some Antigravity builds. */
function decodeArg(value: unknown): unknown {
  if (typeof value !== "string") return value
  const t = value.trim()
  if (t.startsWith('"') || t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t)
    } catch {
      /* raw string */
    }
  }
  return value
}

function responseText(response: unknown): string {
  if (typeof response === "string") return response
  if (!response || typeof response !== "object") return ""
  const r = response as Record<string, unknown>
  return [r.stdout, r.stderr, r.output].filter((x) => typeof x === "string").join("\n")
}

interface Meta {
  at: number
  cwd?: string
  branch?: string
}

function fromClaude(agentKind: AgentKind, raw: unknown, meta: Meta): CaptureEvent {
  const p = parse(claudePayload, raw)
  if (p.mf_test) return { kind: "test", nonce: p.mf_test }
  const cwd = p.cwd ?? meta.cwd
  const ref = p.session_id
    ? compact<SessionRef>({ agent: agentKind, sessionId: p.session_id, transcriptPath: p.transcript_path, cwd, recordedAt: meta.at })
    : undefined
  if (p.hook_event_name === "SessionStart") return ref ? { kind: "session", ref } : { kind: "ignore" }
  if (p.hook_event_name !== "PostToolUse") return { kind: "ignore" }
  if (p.tool_name && !["bash", "shell"].includes(p.tool_name.toLowerCase())) return { kind: "ignore" }
  const command = (p.tool_input as { command?: unknown } | null | undefined)?.command
  if (typeof command !== "string" || command.length > MAX_COMMAND || !isPRCreateCommand(command)) return { kind: "ignore" }
  const related = (p.related_sessions ?? [])
    .filter((s) => s.updatedAt >= meta.at - SESSION_MAX_AGE_MS)
    .map((s) => compact<SessionRef>({ agent: agentKind, sessionId: s.id, cwd, recordedAt: Math.floor(Math.min(s.updatedAt, meta.at)) }))
  return { kind: "pr-command", agent: agentKind, at: meta.at, ref, related, cwd, branch: meta.branch, command, output: responseText(p.tool_response) }
}

function fromAntigravity(raw: unknown, meta: Meta): CaptureEvent {
  const p = parse(antigravityPayload, raw)
  const workspace = p.workspacePaths?.[0]
  const cwd = p.cwd ?? (typeof workspace === "string" && path.isAbsolute(workspace) ? workspace : meta.cwd)
  const ref = p.conversationId
    ? compact<SessionRef>({ agent: "antigravity", sessionId: p.conversationId, transcriptPath: p.transcriptPath, cwd, recordedAt: meta.at })
    : undefined
  if (p.hookEventName === "SessionStart") return ref ? { kind: "session", ref } : { kind: "ignore" }
  if (p.hookEventName !== "PostToolUse" || p.error || p.toolCall?.name !== "run_command") return { kind: "ignore" }
  const command = String(decodeArg(p.toolCall.args?.CommandLine) ?? "")
  if (command.length > MAX_COMMAND || !isPRCreateCommand(command)) return { kind: "ignore" }
  const stepIdx = p.stepIdx === undefined ? undefined : Number(p.stepIdx)
  return {
    kind: "pr-command", agent: "antigravity", at: meta.at, ref, related: [], cwd, branch: meta.branch, command, output: "",
    stepIdx: stepIdx !== undefined && Number.isFinite(stepIdx) ? stepIdx : undefined,
  }
}

/** Accepts the hook/shim envelope, a bare hook payload, or the records today's scripts write. */
export function normalizeEvent(raw: unknown, now: number): CaptureEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BadEvent("not a JSON object")
  const o = raw as Record<string, unknown>
  const clamp = (t: number | undefined) => Math.min(t ?? now, now)

  if ("mf" in o) {
    const e = parse(envelope, o)
    const meta = { at: clamp(e.at), cwd: e.cwd, branch: e.branch }
    return e.agent === "antigravity" ? fromAntigravity(e.payload, meta) : fromClaude(e.agent, e.payload, meta)
  }
  if ("hook_event_name" in o) return fromClaude("claude-code", o, { at: now })
  if ("hookEventName" in o) return fromAntigravity(o, { at: now })
  if (Array.isArray(o.sessions)) {
    const r = parse(prRecordPayload, o)
    return {
      kind: "pr-url", agent: r.agent ?? "manual", at: clamp(r.createdAt), url: r.url, directory: r.directory,
      sessions: r.sessions.map((s) => compact<SessionRef>({ ...s, recordedAt: clamp(s.recordedAt) })),
    }
  }
  if ("url" in o) {
    const g = parse(genericPayload, o)
    const from = g.agent ?? "manual"
    const sessions = g.sessionId ? [compact<SessionRef>({ agent: from, sessionId: g.sessionId, transcriptPath: g.transcriptPath, cwd: g.directory, recordedAt: now })] : []
    return { kind: "pr-url", agent: from, at: now, url: g.url, directory: g.directory, sessions }
  }
  if ("sessionId" in o) {
    const s = parse(sessionRecord, o)
    return { kind: "session", ref: compact<SessionRef>({ ...s, recordedAt: clamp(s.recordedAt) }) }
  }
  throw new BadEvent("unrecognised event")
}
