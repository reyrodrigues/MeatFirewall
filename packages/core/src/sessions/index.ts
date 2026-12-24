import { homedir } from "node:os"
import type { PRDetails, PRFile, PRRecord, SessionRef } from "@meatfirewall/shared"
import type { Clock, DiffTools, FileMap, Logger, Sessions, SessionTranscript, Store, ToolRunner } from "../ports.ts"
import { mapConcurrent } from "../server/async.ts"
import { antigravityMessages, antigravityTouches, parseAntigravityTranscript, type ParsedAntigravity } from "./antigravity.ts"
import { changedLines, chunkDiff, chunkText } from "@meatfirewall/shared"
import { diffHash, fileDiff } from "./diff.ts"
import { discoverSessions } from "./discover.ts"
import { codexMessages, codexTouches } from "./codex.ts"
import { exportOpencodeSession, listOpencodeSessions, opencodeTouchesCached, type OpencodeListEntry } from "./opencode.ts"
import { CACHE_VERSION, claudeTouches, mapTouchesToFiles, renderFileHistory, type SessionTouches } from "./touches.ts"
import { buildDigest, loadClaudeTranscripts, normalizeOpencodeMessages } from "./transcripts.ts"

export type { DiffTools, FileMap, Sessions, SessionTranscript }

export { changedLines, chunkDiff, chunkText, LARGE_FILE_LINES, MAX_CHUNK_ROWS } from "@meatfirewall/shared"
export { diffHash, fileDiff } from "./diff.ts"
export { repoSlug, WINDOW_MS } from "./discover.ts"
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
export {
  codexFiles,
  codexMessages,
  codexTouches,
  parseCodexRollout,
  recentCodexThreads,
  type CodexThread,
  type ParsedCodex,
} from "./codex.ts"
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
export { buildDigest, loadClaudeTranscripts, normalizeClaudeTranscript, normalizeOpencodeMessages, toolSummary } from "./transcripts.ts"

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
  const lists = new Map<string, Promise<OpencodeListEntry[]>>()
  const agParsed = new Map<string, Promise<ParsedAntigravity>>()

  function shareBriefly<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>, keep: (v: T) => boolean): Promise<T> {
    let found = cache.get(key)
    if (!found) {
      found = load()
      cache.set(key, found)
      const forget = () => {
        if (cache.get(key) === found) cache.delete(key)
      }
      // Kept briefly: the two readers do not reach a session at quite the same moment.
      void found.then((value) => (keep(value) ? setTimeout(forget, EXPORT_SHARE_MS).unref() : forget()), forget)
    }
    return found
  }

  const exportOnce = (sessionId: string) => shareBriefly(exports, sessionId, () => exportOpencodeSession(tools, sessionId, logger), Boolean)
  const listOnce = (cwd: string) =>
    shareBriefly(
      lists,
      cwd,
      () => listOpencodeSessions(tools, cwd, 50, logger),
      (v) => v.length > 0,
    )
  const parseAgOnce = (file: string) =>
    shareBriefly(
      agParsed,
      file,
      () => parseAntigravityTranscript(file),
      () => true,
    )

  async function loadAllTranscripts(pr: PRRecord): Promise<SessionTranscript[]> {
    const [claude, rest] = await Promise.all([
      loadClaudeTranscripts(pr, homeDir),
      mapConcurrent(
        pr.sessions.filter((ref) => ref.agent === "opencode" || ref.agent === "antigravity" || ref.agent === "codex"),
        6,
        async (ref): Promise<SessionTranscript | undefined> => {
          try {
            if (ref.agent === "opencode") {
              const exported = await exportOnce(ref.sessionId)
              if (!exported) return undefined
              const normalized = normalizeOpencodeMessages(exported.messages)
              return normalized.length ? { ref, messages: normalized } : undefined
            }
            const messages =
              ref.agent === "codex" ? await codexMessages(ref, homeDir) : await antigravityMessages(ref, homeDir, parseAgOnce)
            return messages.length ? { ref, messages } : undefined
          } catch {
            /* session gone or unreadable */
            return undefined
          }
        },
      ),
    ])
    return [...claude, ...rest.filter((t): t is SessionTranscript => t !== undefined)]
  }

  async function loadSessionTouches(pr: PRRecord): Promise<SessionTouches[]> {
    const loaded = await mapConcurrent(pr.sessions, 6, async (ref): Promise<SessionTouches | undefined> => {
      try {
        if (ref.agent === "claude-code") {
          return { ref, touches: await claudeTouches(ref, store, undefined, homeDir) }
        }
        if (ref.agent === "antigravity") {
          return { ref, touches: await antigravityTouches(ref, store, homeDir, { parseMain: parseAgOnce }) }
        }
        if (ref.agent === "codex") return { ref, touches: await codexTouches(ref, store, homeDir) }
        if (ref.agent === "opencode") {
          // Avoid spawning `opencode session export --standalone` when the touch cache is already fresh.
          const cached = store.getTouches(ref)
          if (cached && !exports.has(ref.sessionId)) {
            const cwd = ref.cwd ?? pr.directory
            if (cwd) {
              const entry = (await listOnce(cwd)).find((s) => s.id === ref.sessionId)
              const updated = entry?.updated ?? entry?.created
              if (updated !== undefined && cached.sig === `v${CACHE_VERSION}|${updated}`) {
                return { ref, touches: cached.touches }
              }
            }
          }
          const exported = await exportOnce(ref.sessionId)
          if (!exported) return cached ? { ref, touches: cached.touches } : undefined
          const sig = exported.info?.time?.updated ? String(exported.info.time.updated) : undefined
          const touches = await opencodeTouchesCached(ref, sig, async () => exported.messages, store)
          return { ref, touches }
        }
      } catch {
        /* unreadable transcript: treat as no touches */
      }
      return undefined
    })
    return loaded.filter((t): t is SessionTouches => t !== undefined)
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
