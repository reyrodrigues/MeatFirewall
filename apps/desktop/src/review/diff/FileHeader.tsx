import { memo } from "react"
import type { AgentKind, FileRow, FileSessionLink } from "@meatfirewall/shared"
import {
  Chip,
  DiffStats,
  Pill,
  SessionCountBadge,
  type ChipDotColor,
} from "../../components"

export interface AskWhyContext {
  path: string
  sessions: FileSessionLink[]
  chunkIndex?: number
}

export interface FileHeaderProps {
  file: FileRow
  sessions: FileSessionLink[]
  large?: boolean
  chunkCount?: number
  activeChunkIndex?: number
  onAskWhy?: (ctx: AskWhyContext) => void
}

const AGENT_LABEL: Record<AgentKind, string> = {
  "claude-code": "Claude",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  manual: "Manual",
}

const AGENT_DOT: Record<AgentKind, ChipDotColor> = {
  "claude-code": "accent",
  opencode: "blue",
  antigravity: "green",
  manual: "muted",
}

function shortSessionId(id: string): string {
  if (id.length <= 10) return id
  return `${id.slice(0, 8)}…`
}

function formatEditCount(edits: number, shellMentions: number): string {
  if (edits > 0) return `${edits} ${edits === 1 ? "edit" : "edits"}`
  if (shellMentions > 0) return `${shellMentions} ${shellMentions === 1 ? "command" : "commands"}`
  return "no edits"
}

export const FileHeader = memo(function FileHeader({
  file,
  sessions,
  large = false,
  chunkCount = 0,
  activeChunkIndex = 0,
  onAskWhy,
}: FileHeaderProps) {
  return (
    <div className="file-head" data-testid="diff-file-header">
      <div className="top">
        <span className="path" title={file.path}>
          {file.path}
        </span>
        <DiffStats additions={file.additions} deletions={file.deletions} size="md" />
        {large && chunkCount > 0 ? (
          <Pill variant="accent" title={`Over 1,000 changed lines, so it is reviewed in ${chunkCount} chunks`}>
            Chunk {activeChunkIndex + 1} of {chunkCount}
          </Pill>
        ) : null}
        {file.verdictStale && <Pill variant="warn">Changed since you decided</Pill>}
        <span className="spacer" />
      </div>

      <div className="touched">
        {/* The sessions arrive a moment after the file; their number is known before. */}
        {sessions.length > 0 ? <span>Edited by</span> : file.sessionCount === 0 ? <SessionCountBadge count={0} /> : null}
        <div className="chips">
          {sessions.length > 0 ? (
            sessions.map((s) => (
              <Chip
                key={`${s.agent}:${s.sessionId}`}
                dotColor={AGENT_DOT[s.agent]}
                title={`${AGENT_LABEL[s.agent]} session ${s.sessionId}`}
              >
                {AGENT_LABEL[s.agent]}
                {/* The id matters only to tell two sessions of the same agent apart. */}
                {sessions.some((o) => o !== s && o.agent === s.agent) && ` ${shortSessionId(s.sessionId)}`}, {formatEditCount(s.edits, s.shellMentions)}
              </Chip>
            ))
          ) : (
            <span className="mf-touched-empty">{file.sessionCount === 0 ? "No agent session was recorded for this file" : `Edited in ${file.sessionCount} agent ${file.sessionCount === 1 ? "session" : "sessions"}`}</span>
          )}
        </div>
        {onAskWhy && (
          <button
            type="button"
            className="mf-ask-btn"
            onClick={() =>
              onAskWhy({
                path: file.path,
                sessions,
                chunkIndex: large && chunkCount > 0 ? activeChunkIndex : undefined,
              })
            }
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" />
            </svg>
            Ask why
          </button>
        )}
      </div>
    </div>
  )
})
