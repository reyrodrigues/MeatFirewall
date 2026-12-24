import { memo, useState } from "react"
import type { AgentKind, FileRow, FileSessionLink } from "@meatfirewall/shared"
import { Button, Chip, DiffStats, Pill, Popover, type ChipDotColor } from "../../components"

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
  /** Shows only the files that this session touched. */
  onShowSessionFiles?: (sessionId: string, label: string) => void
  /** The whole file is shown instead of the diff. Undefined where there is no such view. */
  full?: boolean
  onFull?: (full: boolean) => void
}

const AGENT_LABEL: Record<AgentKind, string> = {
  "claude-code": "Claude",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  codex: "Codex",
  manual: "Manual",
}

const AGENT_DOT: Record<AgentKind, ChipDotColor> = {
  "claude-code": "accent",
  opencode: "blue",
  antigravity: "green",
  codex: "text",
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

const PROMPTS = 3

const when = (at: number) => new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })

/** What this session was asked when it changed the file. */
function SessionDetails({ session, label, onShowFiles }: { session: FileSessionLink; label: string; onShowFiles?: () => void }) {
  const prompts = [...new Set(session.touches.flatMap((t) => (t.prompt?.trim() ? [t.prompt.trim()] : [])))]
  return (
    <div className="mf-session">
      <b>{label}</b>
      <span className="mf-session__meta">
        {formatEditCount(session.edits, session.shellMentions)} to this file{session.lastAt ? `, last on ${when(session.lastAt)}` : ""}
      </span>
      {prompts.length > 0 ? (
        <>
          <span className="mf-session__label">What it was asked</span>
          <ul>
            {prompts.slice(0, PROMPTS).map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          {prompts.length > PROMPTS && <span className="mf-session__meta">and {prompts.length - PROMPTS} more</span>}
        </>
      ) : (
        <span className="mf-session__meta">The session does not say what it was asked.</span>
      )}
      {onShowFiles && (
        <Button size="sm" onClick={onShowFiles}>
          Show only its files
        </Button>
      )}
    </div>
  )
}

export const FileHeader = memo(function FileHeader({
  file,
  sessions,
  large = false,
  chunkCount = 0,
  activeChunkIndex = 0,
  onAskWhy,
  onShowSessionFiles,
  full,
  onFull,
}: FileHeaderProps) {
  const [openId, setOpenId] = useState<string | null>(null)
  const id = (s: FileSessionLink) => `${s.agent}:${s.sessionId}`
  /** The id matters only to tell two sessions of the same agent apart. */
  const name = (s: FileSessionLink) =>
    `${AGENT_LABEL[s.agent]}${sessions.some((o) => o !== s && o.agent === s.agent) ? ` ${shortSessionId(s.sessionId)}` : ""}`
  const opened = sessions.find((s) => id(s) === openId)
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
        {full !== undefined && (
          <div className="mf-view-switch" role="group" aria-label="What to show of this file">
            <button type="button" aria-pressed={!full} onClick={() => onFull?.(false)}>
              Diff
            </button>
            <button
              type="button"
              aria-pressed={full}
              title="The file as it is now, with added and changed lines in green (f)"
              onClick={() => onFull?.(true)}
            >
              Full file
            </button>
          </div>
        )}
      </div>

      <div className="touched">
        {/* The sessions arrive a moment after the file; their number is known before. */}
        {sessions.length > 0 && <span>Edited by</span>}
        {/* One panel for all of them, outside the chips, which may scroll sideways and would cut it off. */}
        {sessions.length > 0 && (
          <Popover
            open={opened !== undefined}
            onOpenChange={(open) => !open && setOpenId(null)}
            aria-label={opened ? `${name(opened)} session` : undefined}
            panelClassName="mf-session-panel"
            trigger={() => (
              <div className="chips">
                {sessions.map((s) => (
                  <button
                    key={id(s)}
                    type="button"
                    className="mf-chip-btn"
                    aria-haspopup="dialog"
                    aria-expanded={openId === id(s)}
                    title="What this session was asked"
                    onClick={() => setOpenId(openId === id(s) ? null : id(s))}
                  >
                    <Chip dotColor={AGENT_DOT[s.agent]}>
                      {name(s)}, {formatEditCount(s.edits, s.shellMentions)}
                    </Chip>
                  </button>
                ))}
              </div>
            )}
          >
            {opened && (
              <SessionDetails
                session={opened}
                label={name(opened)}
                onShowFiles={onShowSessionFiles && (() => (setOpenId(null), onShowSessionFiles(opened.sessionId, name(opened))))}
              />
            )}
          </Popover>
        )}
        <div className="chips">
          {sessions.length > 0 ? null : (
            <span className="mf-touched-empty">
              {file.sessionCount === 0
                ? "No agent session was recorded for this file"
                : `Edited in ${file.sessionCount} agent ${file.sessionCount === 1 ? "session" : "sessions"}`}
            </span>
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
