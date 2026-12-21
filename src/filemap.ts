import type { Plugin } from "@opencode/plugin"
import { antigravityMessages, antigravityTouches } from "./antigravity.ts"
import { fetchFiles } from "./github.ts"
import { claudeTouches, mapTouchesToFiles, opencodeTouchesCached, type FileMap, type SessionTouches } from "./touches.ts"
import { loadClaudeTranscripts, normalizeOpencodeMessages, type SessionTranscript } from "./transcripts.ts"
import type { PRFile, PRRecord } from "./types.ts"

/** Every authoring transcript for a PR: Claude JSONL, OpenCode sessions, Antigravity conversations. */
export async function loadAllTranscripts(ctx: Plugin.Context, pr: PRRecord): Promise<SessionTranscript[]> {
  const out = await loadClaudeTranscripts(pr)
  for (const ref of pr.sessions) {
    if (ref.sessionId === pr.reviewSessionId) continue
    try {
      if (ref.agent === "opencode") {
        const normalized = normalizeOpencodeMessages(await ctx.session.context({ sessionID: ref.sessionId }))
        if (normalized.length) out.push({ ref, messages: normalized })
      } else if (ref.agent === "antigravity") {
        const messages = await antigravityMessages(ref)
        if (messages.length) out.push({ ref, messages })
      }
    } catch {
      /* session gone or unreadable */
    }
  }
  return out
}

/** Extract (cached) file touches for every session attached to a PR. */
export async function loadSessionTouches(ctx: Plugin.Context, pr: PRRecord): Promise<SessionTouches[]> {
  const out: SessionTouches[] = []
  for (const ref of pr.sessions) {
    if (ref.sessionId === pr.reviewSessionId) continue
    try {
      if (ref.agent === "claude-code") {
        out.push({ ref, touches: await claudeTouches(ref) })
      } else if (ref.agent === "antigravity") {
        out.push({ ref, touches: await antigravityTouches(ref) })
      } else if (ref.agent === "opencode") {
        let signature: string | undefined
        try {
          const session: any = await ctx.session.get({ sessionID: ref.sessionId })
          const updated = session?.time?.updated
          if (updated) signature = String(updated)
        } catch {
          continue // session gone
        }
        const touches = await opencodeTouchesCached(ref, signature, () => ctx.session.context({ sessionID: ref.sessionId }))
        out.push({ ref, touches })
      }
    } catch {
      /* unreadable transcript: treat as no touches */
    }
  }
  return out
}

/** File → sessions map for a PR (fetches the file list when not supplied). */
export async function buildFileMap(ctx: Plugin.Context, pr: PRRecord, files?: PRFile[]): Promise<FileMap> {
  const list = files ?? (await fetchFiles(pr).catch(() => [] as PRFile[]))
  return mapTouchesToFiles(pr, list, await loadSessionTouches(ctx, pr))
}
