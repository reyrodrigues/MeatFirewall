import type { AgentKind, FileRow, FileSessionLink } from "@meatfirewall/shared"
import {
  Chip,
  DiffStats,
  IconButton,
  Pill,
  SessionCountBadge,
  SeverityPill,
  type ChipDotColor,
  type SeverityLevel,
} from "../../components"

export interface AskWhyContext {
  path: string
  sessions: FileSessionLink[]
  chunkIndex?: number
}

export interface FileHeaderProps {
  file: FileRow
  sessions: FileSessionLink[]
  severity?: SeverityLevel
  large?: boolean
  chunkCount?: number
  activeChunkIndex?: number
  onAskWhy?: (ctx: AskWhyContext) => void
  onOpenFile?: (path: string) => void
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
  if (shellMentions > 0) return `${shellMentions} shell`
  return "touched"
}

export function FileHeader({
  file,
  sessions,
  severity,
  large = false,
  chunkCount = 0,
  activeChunkIndex = 0,
  onAskWhy,
  onOpenFile,
}: FileHeaderProps) {
  const changedLines = file.additions + file.deletions
  const sessionCount = sessions.length > 0 ? sessions.length : file.sessionCount

  return (
    <div className="file-head" data-testid="diff-file-header">
      <div className="top">
        <span className="path" title={file.path}>
          {file.path}
        </span>
        <DiffStats additions={file.additions} deletions={file.deletions} size="md" />
        {large && chunkCount > 0 ? (
          <>
            <Pill
              variant="warn"
              icon={
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M3 10h18M9 10v10" />
                </svg>
              }
            >
              Large file · {changedLines.toLocaleString("en-US")} changed lines
            </Pill>
            <Pill variant="accent">
              Chunk {activeChunkIndex + 1} of {chunkCount}
            </Pill>
          </>
        ) : severity !== undefined ? (
          <SeverityPill severity={severity} />
        ) : null}
        {file.verdictStale && <Pill variant="warn">Changed since your verdict</Pill>}
        <span className="spacer" />
        {onOpenFile && (
          <IconButton
            size="sm"
            subtle
            aria-label={`Open ${file.path}`}
            title="Open file"
            onClick={() => onOpenFile(file.path)}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
            </svg>
          </IconButton>
        )}
      </div>

      <div className="touched">
        <span>Touched by</span>
        <SessionCountBadge count={sessionCount} />
        <div className="chips">
          {sessions.length > 0 ? (
            sessions.map((s) => (
              <Chip
                key={`${s.agent}:${s.sessionId}`}
                dotColor={AGENT_DOT[s.agent]}
                title={`${AGENT_LABEL[s.agent]} session ${s.sessionId}`}
              >
                {AGENT_LABEL[s.agent]} · {shortSessionId(s.sessionId)} · {formatEditCount(s.edits, s.shellMentions)}
              </Chip>
            ))
          ) : (
            <span className="mf-touched-empty">No captured sessions</span>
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
}
