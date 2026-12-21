import { homedir } from "node:os"
import type { PRDetails, PRFile, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { Clock, DiffTools, FileMap, Logger, Sessions, SessionTranscript, Store, ToolRunner } from "../ports.ts"
import { antigravityMessages, antigravityTouches } from "./antigravity.ts"
import { changedLines, chunkDiff, chunkText } from "./chunks.ts"
import { diffHash, fileDiff } from "./diff.ts"
import { discoverSessions } from "./discover.ts"
import { exportOpencodeSession, opencodeTouchesCached } from "./opencode.ts"
import { claudeTouches, mapTouchesToFiles, renderFileHistory, type SessionTouches } from "./touches.ts"
import { buildDigest, loadClaudeTranscripts, normalizeOpencodeMessages } from "./transcripts.ts"

export type { DiffTools, FileMap, Sessions, SessionTranscript }

export { changedLines, chunkDiff, chunkText, LARGE_FILE_LINES, MAX_CHUNK_ROWS } from "./chunks.ts"
export { diffHash, fileDiff } from "./diff.ts"
export { githubSlug, WINDOW_MS } from "./discover.ts"
export {
  exportOpencodeSession,
  listOpencodeSessions,
  opencodeTouches,
  opencodeTouchesCached,
  parseOpencodeExport,
  parseOpencodeList,
  type OpencodeExport,
  type OpencodeListEntry,
  type OpencodeSessionInfo,
} from "./opencode.ts"
export {
  antigravityChildren,
  antigravityMessages,
  antigravityTouches,
  antigravityTranscript,
  decodeArg,
  parseAntigravityTranscript,
  type ChildConversation,
  type ParsedAntigravity,
} from "./antigravity.ts"
export { mutatingSegments, shellSegments, shellWords } from "./shell.ts"
export {
  CACHE_VERSION,
  PROMPT_MAX,
  RATIONALE_MAX,
  claudeTouches,
  clip,
  extractClaudeFile,
  gitRoot,
  mapTouchesToFiles,
  renderFileHistory,
  sessionKeyOf,
  touchMatchesChunk,
  touchesFromTool,
  type SessionTouches,
  type TouchStore,
} from "./touches.ts"
export {
  buildDigest,
  loadClaudeTranscripts,
  normalizeClaudeTranscript,
  normalizeOpencodeMessages,
  toolSummary,
} from "./transcripts.ts"

/** Pure diff, chunking, digest, and per-file history helpers implementing the `DiffTools` port. */
export const diffTools: DiffTools = {
  fileDiff,
  diffHash,
  chunkDiff,
  chunkText,
  changedLines,
  buildDigest,
  renderFileHistory,
}

export interface SessionsDeps {
  store: Pick<Store, "listSessions" | "getTouches" | "putTouches">
  tools: ToolRunner
  clock?: Clock
  logger?: Logger
  /** Override home directory (defaults to `os.homedir()`; primarily for tests). */
  homeDir?: string
}

const EXPORT_SHARE_MS = 2_000

/** Create an implementation of the `Sessions` port. */
export function createSessions(deps: SessionsDeps): Sessions {
  const { store, tools, logger } = deps
  const clock: Clock = deps.clock ?? { now: () => Date.now() }
  const homeDir = deps.homeDir ?? homedir()
  const rootCache = new Map<string, string | null>()
  const slugCache = new Map<string, Set<string>>()

  /** One export per session serves the transcript and the touch reader of the same load. */
  const exports = new Map<string, ReturnType<typeof exportOpencodeSession>>()
  function exportOnce(sessionId: string) {
    let found = exports.get(sessionId)
    if (!found) {
      found = exportOpencodeSession(tools, sessionId, logger)
      exports.set(sessionId, found)
      const forget = () => exports.delete(sessionId)
      // Kept briefly: the two readers do not reach a session at quite the same moment.
      void found.then((value) => (value ? setTimeout(forget, EXPORT_SHARE_MS).unref() : forget()), forget)
    }
    return found
  }

  async function loadAllTranscripts(pr: PRRecord): Promise<SessionTranscript[]> {
    const out = await loadClaudeTranscripts(pr)
    for (const ref of pr.sessions) {
      try {
        if (ref.agent === "opencode") {
          const exported = await exportOnce(ref.sessionId)
          if (!exported) continue
          const normalized = normalizeOpencodeMessages(exported.messages)
          if (normalized.length) out.push({ ref, messages: normalized })
        } else if (ref.agent === "antigravity") {
          const messages = await antigravityMessages(ref, homeDir)
          if (messages.length) out.push({ ref, messages })
        }
      } catch {
        /* session gone or unreadable */
      }
    }
    return out
  }

  async function loadSessionTouches(pr: PRRecord): Promise<SessionTouches[]> {
    const out: SessionTouches[] = []
    for (const ref of pr.sessions) {
      try {
        if (ref.agent === "claude-code") {
          out.push({ ref, touches: await claudeTouches(ref, store) })
        } else if (ref.agent === "antigravity") {
          out.push({ ref, touches: await antigravityTouches(ref, store, homeDir) })
        } else if (ref.agent === "opencode") {
          const exported = await exportOnce(ref.sessionId)
          if (!exported) {
            const cached = store.getTouches(ref)
            if (cached) out.push({ ref, touches: cached.touches })
            continue
          }
          const sig = exported.info?.time?.updated ? String(exported.info.time.updated) : undefined
          const touches = await opencodeTouchesCached(ref, sig, async () => exported.messages, store)
          out.push({ ref, touches })
        }
      } catch {
        /* unreadable transcript: treat as no touches */
      }
    }
    return out
  }

  return {
    transcripts(pr: PRRecord): Promise<SessionTranscript[]> {
      return loadAllTranscripts(pr)
    },

    async fileMap(pr: PRRecord, files: PRFile[]): Promise<FileMap> {
      const touches = await loadSessionTouches(pr)
      return mapTouchesToFiles(tools, pr, files, touches, rootCache)
    },

    discover(
      pr: PRRecord,
      files: PRFile[],
      details?: PRDetails,
    ): Promise<{ sessions: SessionRef[]; directory?: string; candidates: number }> {
      return discoverSessions({ store, tools, clock, logger, homeDir, rootCache, slugCache }, pr, files, details)
    },
  }
}
