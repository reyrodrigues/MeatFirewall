import { Fragment, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject, useLayoutEffect } from "react"
import type { PRSummary, PRView } from "@meatfirewall/shared"
import {
  Button,
  DiffStats,
  IconButton,
  Input,
  NoticeBanner,
  Popover,
  cx,
} from "../../components"
import { keyLabel } from "../../platform.ts"
import { WrittenContextNotice } from "./WrittenContextNotice.tsx"

export interface PrPickerProps {
  prs: ReadonlyArray<PRSummary>
  selectedPrId: string | null
  activeView?: PRView
  onSelectPr: (prId: string) => void
  onAddPr: (url: string) => Promise<void>
  onRefreshPr: () => Promise<void>
  onClosePr: (prId: string) => Promise<void>
  refreshing?: boolean
  addOpen: boolean
  onAddOpenChange: (open: boolean) => void
  addInputRef?: RefObject<HTMLInputElement | null>
  /** Real file/diff counts computed from activeView.files when available. */
  activeCounts?: { files: number; additions: number; deletions: number }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

function formatPosted(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

export function PrPicker({
  prs,
  selectedPrId,
  activeView,
  onSelectPr,
  onAddPr,
  onRefreshPr,
  onClosePr,
  refreshing = false,
  addOpen,
  onAddOpenChange,
  addInputRef,
  activeCounts,
}: PrPickerProps) {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [url, setUrl] = useState("")
  const [addError, setAddError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [closingId, setClosingId] = useState<string | null>(null)
  const localInputRef = useRef<HTMLInputElement | null>(null)
  const inputRef = addInputRef ?? localInputRef

  const grouped = useMemo(() => {
    const groups = [["Assigned to you", "assigned"], ["Opened by you", "author"], ["Others", null]] as const
    return groups.flatMap(([heading, role]) => prs.filter((p) => p.role === role).map((pr, i) => ({ pr, heading: i === 0 ? heading : null })))
  }, [prs])
  const selectedSummary = prs.find((p) => p.id === selectedPrId) ?? null
  const isExternal = Boolean(activeView?.remoteContext || (activeView?.viewer && !activeView.viewer.isAuthor))

  // In the same frame, so nothing typed or pasted right after ⌘N is lost.
  useLayoutEffect(() => {
    if (addOpen) {
      // Focus the URL input on the next tick so it is mounted and visible.
      inputRef.current?.focus()
    }
    return undefined
  }, [addOpen, inputRef])

  const handleAddSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = url.trim()
    if (!trimmed) {
      setAddError("Paste a GitHub pull request URL.")
      return
    }
    setAdding(true)
    setAddError(null)
    try {
      await onAddPr(trimmed)
      setUrl("")
      onAddOpenChange(false)
    } catch (err) {
      setAddError(err instanceof Error ? err.message : "The pull request could not be added. Check the link and try again.")
    } finally {
      setAdding(false)
    }
  }

  const handleUrlKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === "Escape") {
      e.preventDefault()
      setAddError(null)
      onAddOpenChange(false)
    }
  }

  const handleClose = async (id: string) => {
    setClosingId(id)
    try {
      await onClosePr(id)
    } finally {
      setClosingId(null)
    }
  }

  const handleListKeyDown = (e: KeyboardEvent<HTMLDivElement>, close: () => void) => {
    if (prs.length === 0) return
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-pr-option]"))
    const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      buttons[(currentIdx + 1 + buttons.length) % buttons.length]?.focus()
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      buttons[(currentIdx - 1 + buttons.length) % buttons.length]?.focus()
    } else if (e.key === "Home") {
      e.preventDefault()
      buttons[0]?.focus()
    } else if (e.key === "End") {
      e.preventDefault()
      buttons[buttons.length - 1]?.focus()
    } else if (e.key === "Escape") {
      e.preventDefault()
      close()
    }
  }

  const fileCount = activeCounts?.files ?? selectedSummary?.files ?? null
  const additions = activeCounts?.additions ?? selectedSummary?.additions ?? null
  const deletions = activeCounts?.deletions ?? selectedSummary?.deletions ?? null
  const author = activeView?.details?.author ?? selectedSummary?.author ?? null

  const subParts: string[] = []
  // The title bar names the repository. Without a title the number is on the first line already.
  if (selectedSummary?.title) subParts.push(`#${selectedSummary.number}`)
  if (isExternal && author) subParts.push(`by @${author}`)
  if (fileCount !== null) subParts.push(`${fileCount} ${fileCount === 1 ? "file" : "files"}`)
  if (additions !== null && deletions !== null) {
    subParts.push(`+${additions.toLocaleString("en-US")} \u2212${deletions.toLocaleString("en-US")}`)
  }

  return (
    <div className="left-head">
      <div className="brand-row">
        <span className="name">Pull requests</span>
        <span className="spacer" />
        {selectedPrId && (
          <IconButton
            aria-label="Refresh"
            title="Refresh from GitHub"
            aria-busy={refreshing || undefined}
            disabled={refreshing}
            onClick={() => void onRefreshPr()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6" />
            </svg>
          </IconButton>
        )}
        {selectedSummary && (
          <IconButton
            aria-label="Close PR"
            title="Close this pull request: take it out of your list. Nothing changes on GitHub."
            disabled={closingId === selectedSummary.id}
            onClick={() => void handleClose(selectedSummary.id)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </IconButton>
        )}
        <IconButton
          aria-label="Add PR"
          title={`Add a pull request (${keyLabel("⌘N")})`}
          aria-expanded={addOpen}
          onClick={() => {
            setAddError(null)
            onAddOpenChange(!addOpen)
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </IconButton>
      </div>

      {prs.length > 0 && (
        <Popover
          open={popoverOpen}
          onOpenChange={setPopoverOpen}
          aria-label="Pull requests"
          className="mf-pr-popover-anchor"
          panelClassName="mf-pr-popover"
          trigger={({ toggle, ...aria }) => (
            <button
              type="button"
              className="mf-pr-trigger"
              onClick={toggle}
              aria-label="Select pull request"
              {...aria}
            >
              <span className="mf-pr-trigger__mark" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <circle cx="6" cy="5" r="2" />
                  <circle cx="6" cy="19" r="2" />
                  <circle cx="18" cy="19" r="2" />
                  <path d="M6 7v10M18 17V9a4 4 0 0 0-4-4h-3" />
                </svg>
              </span>
              <div className="mf-pr-trigger__info">
                <div className="mf-pr-trigger__title">
                  {selectedSummary ? (selectedSummary.title ?? `${selectedSummary.repo} #${selectedSummary.number}`) : "Select a pull request"}
                </div>
                {subParts.length > 0 && <div className="mf-pr-trigger__sub">{subParts.join(" · ")}</div>}
              </div>
              <svg
                className="mf-pr-trigger__chev"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
          )}
        >
          {({ close }) => (
            <>
              <div className="mf-pr-popover__head">
                <span>Pull requests ({prs.length})</span>
              </div>
              <div
                className="mf-pr-popover__list"
                role="listbox"
                aria-label="Pull request list"
                onKeyDown={(e) => handleListKeyDown(e, close)}
              >
                {grouped.map(({ pr, heading }) => {
                  const isSelected = pr.id === selectedPrId
                  return (
                    <Fragment key={pr.id}>
                    {heading && <div className="mf-pr-popover__group" role="presentation">{heading}</div>}
                    <div className="mf-pr-item__row">
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-pr-option={pr.id}
                        className={cx("mf-pr-item", isSelected && "is-selected")}
                        onClick={() => {
                          onSelectPr(pr.id)
                          close()
                        }}
                      >
                        <div className="mf-pr-item__main">
                          <div className="mf-pr-item__title">{pr.title ?? `${pr.repo} #${pr.number}`}</div>
                          <div className="mf-pr-item__meta">
                            <span className="mf-pr-item__repo">
                              {pr.owner}/{pr.repo} #{pr.number}
                            </span>
                            {pr.role !== "author" && pr.author && <span className="mf-pr-item__author">@{pr.author}</span>}
                            {pr.additions !== null && pr.deletions !== null && (
                              <DiffStats additions={pr.additions} deletions={pr.deletions} />
                            )}
                          </div>
                        </div>
                      </button>
                      <IconButton
                        size="sm"
                        subtle
                        aria-label={`Close ${pr.repo} #${pr.number}`}
                        title="Close: take it out of this list. Nothing changes on GitHub."
                        disabled={closingId === pr.id}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleClose(pr.id)
                        }}
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                          <path d="M18 6 6 18M6 6l12 12" />
                        </svg>
                      </IconButton>
                    </div>
                    </Fragment>
                  )
                })}
              </div>
            </>
          )}
        </Popover>
      )}

      {addOpen && (
        <form className="mf-add-pr-form" onSubmit={(e) => void handleAddSubmit(e)} noValidate>
          <Input
            ref={inputRef}
            size="sm"
            label="Pull request URL"
            placeholder="https://github.com/owner/repo/pull/123"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value)
              if (addError) setAddError(null)
            }}
            onKeyDown={handleUrlKeyDown}
            error={addError ?? undefined}
            disabled={adding}
          />
          <div className="mf-add-pr-form__actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={adding}
              onClick={() => {
                setAddError(null)
                onAddOpenChange(false)
              }}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={adding}>
              Add
            </Button>
          </div>
        </form>
      )}

      {activeView?.remoteContext && (
        <NoticeBanner
          variant="info"
          className="mf-left-banner mf-left-banner--inline"
          title={`Using @${activeView.remoteContext.author}'s review context`}
        >
          {plural(activeView.remoteContext.reusedBriefs, "brief")} and {plural(activeView.remoteContext.sessions, "agent session")}, posted{" "}
          {formatPosted(activeView.remoteContext.updatedAt)}
        </NoticeBanner>
      )}
      {activeView?.writtenContext && <WrittenContextNotice key={activeView.pr.id} context={activeView.writtenContext} />}
    </div>
  )
}
