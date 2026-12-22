/**
 * Transcripts may only be read from the agent's own folder, after resolving
 * symlinks. Inbox events and stored sessions are untrusted input.
 */
import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { AgentKind } from "@meatfirewall/shared"
import { ANTIGRAVITY_APP_DIRS } from "./antigravity.ts"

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
  return []
}

/**
 * Returns `candidate` (resolved when `mustExist` is true) only if it lies strictly
 * inside one of the agent's transcript folders after symlink resolution.
 * When `sessionId` is given for `claude-code`, also requires `<root>/<project>/<sessionId>.jsonl`.
 */
export function safeTranscriptPath(
  agent: AgentKind,
  candidate: string | undefined,
  homeDir = homedir(),
  opts: { mustExist?: boolean; sessionId?: string } = {},
): string | undefined {
  if (!candidate || candidate.length > 4096 || candidate.includes("\0") || !path.isAbsolute(candidate)) return undefined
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
      // Must be `<realRoot>/<projectDir>/<sessionId>.jsonl`.
      if (path.basename(target) !== `${opts.sessionId}.jsonl`) return undefined
      if (path.dirname(path.dirname(target)) !== realRoot) return undefined
    }
    return opts.mustExist ? target : candidate
  }
  return undefined
}
