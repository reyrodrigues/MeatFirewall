/**
 * Transcripts may only be read from the agent's own folder, after resolving
 * symlinks. Inbox events and stored sessions are untrusted input.
 */
import { lstatSync, realpathSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { zstdDecompress } from "node:zlib"
import type { AgentKind } from "@meatfirewall/shared"
import { ANTIGRAVITY_APP_DIRS } from "./antigravity.ts"

/** Safe alphabet for session/conversation IDs used in file paths and CLI args. */
export const SAFE_SESSION_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$/
export const isSafeSessionId = (id: string | undefined): id is string => typeof id === "string" && SAFE_SESSION_ID.test(id)

/** Hard cap on a single transcript file read into memory. */
export const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024

const unzstd = promisify(zstdDecompress)

/** Reads a regular transcript file only if it is within MAX_TRANSCRIPT_BYTES, unpacked when it is a .zst. */
export async function readTranscriptFile(file: string): Promise<string | undefined> {
  try {
    const s = await stat(file)
    if (!s.isFile() || s.size > MAX_TRANSCRIPT_BYTES) return undefined
    if (file.endsWith(".zst")) return (await unzstd(await readFile(file), { maxOutputLength: MAX_TRANSCRIPT_BYTES })).toString("utf8")
    return await readFile(file, "utf8")
  } catch {
    return undefined
  }
}

/** Resolves links in the longest existing prefix of `p`, rejecting dangling symlinks. */
function realExisting(p: string): string | undefined {
  const full = path.resolve(p)
  try {
    return realpathSync(full)
  } catch {
    try {
      if (lstatSync(full).isSymbolicLink()) return undefined
    } catch {
      /* path does not exist yet */
    }
    const parent = path.dirname(full)
    if (parent === full) return full
    const realParent = realExisting(parent)
    return realParent ? path.join(realParent, path.basename(full)) : undefined
  }
}

function isInside(target: string, root: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  return target.startsWith(prefix)
}

/** Allowed transcript roots for an agent. */
export function transcriptRoots(agent: AgentKind, homeDir = homedir()): string[] {
  if (agent === "claude-code") return [path.join(homeDir, ".claude", "projects")]
  if (agent === "antigravity") return ANTIGRAVITY_APP_DIRS.map((d) => path.join(homeDir, ".gemini", d, "brain"))
  if (agent === "codex") return ["sessions", "archived_sessions"].map((d) => path.join(homeDir, ".codex", d))
  return []
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const ROLLOUT = new RegExp(`^(rollout-[0-9T-]{19}-(${UUID})(?:_${UUID})?\\.jsonl)(?:\\.zst)?$`)

/** The thread a Codex transcript belongs to, and its name before compression. */
export function codexRolloutName(file: string): { name: string; threadId: string } | undefined {
  const m = ROLLOUT.exec(path.basename(file))
  return m ? { name: m[1]!, threadId: m[2]! } : undefined
}

/**
 * Returns `candidate` (resolved when `mustExist` is true) only if it lies strictly
 * inside one of the agent's transcript folders after symlink resolution.
 * When `sessionId` is given:
 * - `claude-code`: requires `<root>/<project>/<sessionId>.jsonl`.
 * - `antigravity`: requires `<root>/<sessionId>/.system_generated/logs/transcript.jsonl`.
 * - `codex`: requires `rollout-<time>-<sessionId>.jsonl`, in any folder below the root.
 */
export function safeTranscriptPath(
  agent: AgentKind,
  candidate: string | undefined,
  homeDir = homedir(),
  opts: { mustExist?: boolean; sessionId?: string } = {},
): string | undefined {
  if (!candidate || candidate.length > 4096 || candidate.includes("\0") || !path.isAbsolute(candidate)) return undefined
  if (opts.sessionId !== undefined && !isSafeSessionId(opts.sessionId)) return undefined
  const roots = transcriptRoots(agent, homeDir)
  if (roots.length === 0) return undefined

  let target: string | undefined
  if (opts.mustExist) {
    try {
      const real = realpathSync(candidate)
      if (!lstatSync(real).isFile()) return undefined
      target = real
    } catch {
      return undefined
    }
  } else {
    target = realExisting(candidate)
    if (!target) return undefined
  }

  for (const root of roots) {
    let realRoot: string | undefined
    if (opts.mustExist) {
      try {
        realRoot = realpathSync(root)
      } catch {
        continue
      }
    } else {
      realRoot = realExisting(root)
    }
    if (!realRoot || !isInside(target, realRoot)) continue
    if (agent === "claude-code" && opts.sessionId) {
      if (path.basename(target) !== `${opts.sessionId}.jsonl`) return undefined
      if (path.dirname(path.dirname(target)) !== realRoot) return undefined
    } else if (agent === "antigravity" && opts.sessionId) {
      const expected = path.join(realRoot, opts.sessionId, ".system_generated", "logs", "transcript.jsonl")
      if (target !== expected) return undefined
    } else if (agent === "codex" && opts.sessionId) {
      if (codexRolloutName(target)?.threadId !== opts.sessionId) return undefined
    }
    return opts.mustExist ? target : candidate
  }
  return undefined
}
