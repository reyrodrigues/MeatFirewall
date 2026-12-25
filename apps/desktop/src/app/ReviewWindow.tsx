/** The three panes, the verdict bar and the submit dialog, all reading one selection. */
import {
  canChat,
  codeHostOf,
  pageOf,
  pathDigest,
  toAppError,
  type Brief,
  type BriefStep,
  type ModelRef,
  type PRView,
  type ReviewMove,
  type SearchHit,
  type Settings,
} from "@meatfirewall/shared"
import { useCallback, useEffect, useEffectEvent, useMemo, useReducer, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { useConnectionsAndModels } from "../bridge/hooks.ts"
import { useCore, useEvent } from "../bridge/index.tsx"
import { Button, NoticeBanner, Tabs } from "../components/index.ts"
import { AutopilotBar, BriefPane, useAutopilot, useBriefs, useChunkBrief } from "../review/brief/index.ts"
import { AuthorComments, browserStorage, ChatPane, createDraftStore, type ChatHandle, type TextFieldHandle } from "../review/chat/index.ts"
import { LineComments, useLineComments, type LineItem } from "../review/comments/index.ts"
import { BlameBar } from "../review/blame/index.ts"
import { createLineSelection, DiffPane, type AskWhyContext, type DiffMover, type LoadedDiff } from "../review/diff/index.ts"
import { computeReviewOrder, LeftPane, usePrData, type LeftPaneHandle } from "../review/files/index.ts"
import { SubmitDialog, VerdictBar } from "../review/submit/index.ts"
import { Description } from "./Description.tsx"
import { ModelPickerPopover } from "../model-picker/index.ts"
import { createVoiceSource } from "./client.ts"
import { useCommands } from "./commands.ts"
import { openExternal, trustCodeHost } from "./external.ts"
import { useLetterKeys } from "./letterKeys.ts"
import { Shortcuts } from "./Shortcuts.tsx"
import { destination, nextUndecided, nextUnwalked, parseCommand, type Place } from "./moves.ts"
import { fileKey, initialReviewState, reviewReducer, shownFor } from "./reviewState.ts"
import { isTextEntry } from "./textEntry.ts"
import { HomeScreen } from "./HomeScreen.tsx"
import { PanelEdge, usePanels, type Side } from "./panels.tsx"
import { SearchPalette, type SearchAction } from "./SearchPalette.tsx"
import { Titlebar, Toasts, type Toast } from "./Titlebar.tsx"
import type { Updates } from "./updates.ts"
import { isSend, parseSpoken, spokenNames } from "../voice/spoken.ts"
import { usePushToTalk } from "../voice/pushToTalk.ts"
import { useVoice } from "../voice/useVoice.ts"
import { SetupWelcome, type OnboardingStep } from "../onboarding/index.ts"
import { SpokenPrompt, useSpokenReview } from "./useSpokenReview.tsx"
import { VoiceButtons, VoiceCaption } from "../voice/VoiceButtons.tsx"

export interface ReviewWindowProps {
  settings: Settings | undefined
  onOpenSettings(section?: string): void
  /** Opens the setup at a step: 1 for GitHub or GitLab, 2 for the reviewer model. */
  onSetup(step: OnboardingStep): void
  onChooseModel(model: ModelRef): void
  onVoice(patch: Partial<Settings["voice"]>): void
  /** Settings, first run or the core-failed screen is on top. */
  covered: boolean
  /** The settings are known, or could not be read. */
  settled: boolean
  /** The person has seen the list and how a review works. */
  onIntroduced(): void
  reconnecting: boolean
  updates: Updates
}

/** How long a file has to be on screen before the keyboard can approve it. */
const SEEN_MS = 1000

type Pane = "files" | "diff" | "brief"
type Tab = "brief" | "comments" | "chat"
const PANES: [Pane, string][] = [
  ["files", "Files"],
  ["diff", "Diff"],
  ["brief", "Brief and comments"],
]

/** How much the tab holds, the author's included. Amber when the author flagged this file. */
function Count({ count, flagged }: { count: number; flagged?: boolean }) {
  if (count === 0) return null
  return (
    <span className="app-count" data-flagged={flagged || undefined} title={flagged ? "The author flagged this file" : undefined}>
      {count}
      {flagged && <span className="mfc-sr">, flagged by the author</span>}
    </span>
  )
}

/** A place to go back to. `top` is how far the diff was scrolled. */
type Visited = { home: true } | { home?: false; prId: string; path: string; chunk?: number; top: number }
const TRAIL_LENGTH = 50
const DIFF_SCROLL = ".app-diff .diff-scroll, .app-diff .chunk-stack"

export function ReviewWindow({
  settings,
  onOpenSettings,
  onSetup,
  onChooseModel,
  onVoice,
  covered,
  settled,
  onIntroduced,
  reconnecting,
  updates,
}: ReviewWindowProps) {
  const core = useCore()
  const [state, dispatch] = useReducer(reviewReducer, initialReviewState)
  /** The list of pull requests is on screen, over the review. */
  const [homeOpen, setHome] = useState(false)
  // The first time, nothing opens by itself: it would send a pull request nobody chose to the model.
  const [introducedNow, setIntroducedNow] = useState(false)
  const introduce = Boolean(settings && !settings.introduced) && !introducedNow
  const [drafts] = useState(() => createDraftStore(browserStorage()))
  const [composerOpen, setComposerOpen] = useState(false)
  const [submitOpen, setSubmitOpen] = useState(false)
  /** What the window showed when the dialog opened. New commits may arrive behind it. */
  const submitted = useRef<{ shownHeadSha?: string; shownFiles?: PRView["files"] }>({})
  const [pickerOpen, setPickerOpen] = useState(false)
  const [searching, setSearching] = useState(false)
  const [keysOpen, setKeysOpen] = useState(false)
  const letters = settings?.keyboard.letters ?? false
  /** The line a search led to. Shown like a walkthrough step, until the person moves on. */
  const [foundRow, setFoundRow] = useState<{ key: string; step: BriefStep; concern?: number } | null>(null)
  /** Which pane shows when the window is too narrow for all three (app.css). */
  const [pane, setPane] = useState<Pane>("diff")
  const paneRef = useRef(pane)
  paneRef.current = pane
  // At once: what is focused next may be in a pane that is hidden until then. Skip when already shown.
  const { panels, change: changePanel, style: panelStyle } = usePanels()
  const panelsRef = useRef(panels)
  panelsRef.current = panels
  const showPane = useCallback(
    (next: Pane) => {
      setHome(false)
      if (next !== "diff" && panelsRef.current[next].hidden) flushSync(() => changePanel(next, { hidden: false }))
      if (paneRef.current === next) return
      paneRef.current = next
      flushSync(() => setPane(next))
    },
    [changePanel],
  )
  const togglePanel = useCallback((side: Side) => changePanel(side, { hidden: !panelsRef.current[side].hidden }), [changePanel])
  const reviewBox = useRef<HTMLDivElement>(null)
  const [chatBusy, setChatBusy] = useState(false)
  const [described, setDescribed] = useState(false)
  const leftPane = useRef<LeftPaneHandle>(null)
  const model = settings?.reviewerModel ?? null
  const hosts = useConnectionsAndModels({ models: false, filterUnsaved: false })
  const chatModel = settings?.chatModel ?? model
  const host = chatModel ? hosts.connections.find((c) => c.id === chatModel.connectionId) : undefined
  /** Set while the model to chat with is a coding agent on this computer: no chat, and no voice either. */
  const chatOff = host && !canChat(host) ? `${host.name} only writes briefs, so chat and voice are off.` : undefined
  // Not before it is known which it is: the microphone must not open for a moment first.
  const voiceOff = Boolean(chatOff) || !settings || Boolean(chatModel && !host && hosts.loading)

  // ------------------------------------------------------------------ PR & briefs (single source of truth)

  const introducedRef = useRef(() => {})
  introducedRef.current = () => {
    if (!introduce) return
    setIntroducedNow(true)
    onIntroduced()
  }
  const rememberRef = useRef(() => {})
  const switchPr = useCallback((next: string | null) => {
    apRef.current?.pause()
    setComposerOpen(false)
    setSubmitOpen(false)
    dispatch({ type: "selectPr", prId: next })
  }, [])
  /** Chosen by the person. */
  const selectPr = useCallback(
    (next: string | null) => {
      if (next !== prIdRef.current) rememberRef.current()
      switchPr(next)
      if (next === null) return
      setHome(false)
      introducedRef.current()
    },
    [switchPr],
  )

  const prData = usePrData(state.prId, switchPr, !settled || introduce || homeOpen)
  const { prs, all: allPrs, prId, view, addPr, closePr, refreshPr, refetchList, refetchView } = prData
  // Also with nothing in the list: from there one can be found.
  const canHome = Boolean(prs) && !(prs?.length === 0 && prData.checking)
  const home = canHome && (homeOpen || (introduce && !prId && Boolean(prs?.length)))
  const homeRef = useRef(home)
  homeRef.current = home
  const homeSearch = useRef<HTMLInputElement>(null)
  const emptyRef = useRef(false)
  emptyRef.current = prs?.length === 0
  const goHome = useCallback(() => {
    // Back to the review, if one is open, or to the setup.
    if (homeRef.current) return void ((prIdRef.current || emptyRef.current) && setHome(false))
    apRef.current?.pause()
    setHome(true)
  }, [])
  const prIdRef = useRef(prId)
  prIdRef.current = prId
  const briefsHook = useBriefs(prId)
  const { state: briefs, startBriefs, rebrief, refetch: refetchBriefs, loadError: briefsLoadError } = briefsHook

  // ------------------------------------------------------------------ file and chunk

  const files = useMemo(() => view?.files ?? [], [view?.files])
  const priority = view?.writtenContext?.order
  const order = useMemo(() => {
    if (files.length > 0 && (!briefsHook.orderSynced || !briefs?.order.length)) {
      return computeReviewOrder(files, briefsHook.briefsByPath, priority)
    }
    return briefs?.order.length ? briefs.order : (view?.order ?? [])
  }, [files, briefsHook.orderSynced, briefsHook.briefsByPath, briefs?.order, view?.order, priority])
  const stored = prId ? state.paths[prId] : undefined
  const has = (p: string | undefined) => (p && files.some((f) => f.path === p) ? p : undefined)
  const path = view ? (has(stored) ?? has(view.pr.autopilotPath) ?? has(order[0]) ?? files[0]?.path ?? null) : null
  const file = files.find((f) => f.path === path) ?? null
  useEffect(() => {
    if (prId) dispatch({ type: "pin", prId, path: path ?? undefined })
  }, [prId, path])

  const key = prId && path ? fileKey(prId, path) : ""
  // Kept for one file: the next one opens on its brief again.
  const [tabFor, setTabFor] = useState<{ key: string; tab: Tab } | null>(null)
  const tab = tabFor?.key === key ? tabFor.tab : "brief"
  const showTab = (next: Tab, forKey = key) => setTabFor({ key: forKey, tab: next })
  const chunkIndex = file?.large ? (state.chunks[key] ?? file.progress?.current ?? 0) : undefined
  const shown = shownFor(state, prId, path)
  // A pure rename has no diff to load: the old and new path on screen are the whole change.
  const diffHash = shown?.hash ?? (file?.pureRename ? file.diffHash : undefined)

  // ------------------------------------------------------------------ going back

  const [trail, setTrail] = useState<Visited[]>([])
  /** Called before the person is taken somewhere else. */
  rememberRef.current = () => {
    if (!home && (!prId || !path)) return
    const at: Visited = home
      ? { home: true }
      : { prId: prId!, path: path!, chunk: chunkIndex, top: document.querySelector(DIFF_SCROLL)?.scrollTop ?? 0 }
    setTrail((before) => {
      const last = before.at(-1)
      // One jump may pass here twice.
      const same = last && (at.home ? last.home : !last.home && last.prId === at.prId && last.path === at.path && last.chunk === at.chunk)
      return [...(same ? before.slice(0, -1) : before), at].slice(-TRAIL_LENGTH)
    })
  }
  // One may have left the list since, or the pull request may have lost the file.
  const reachable = trail.filter(
    (v) => v.home || (allPrs?.some((p) => p.id === v.prId) && (v.prId !== prId || files.some((f) => f.path === v.path))),
  )
  const backTo = reachable.at(-1)
  const backLabel = !backTo
    ? undefined
    : backTo.home
      ? "your pull requests"
      : backTo.prId === prId
        ? backTo.path
        : (allPrs?.find((p) => p.id === backTo.prId)?.title ?? backTo.path)
  const restore = useRef<{ key: string; top: number } | null>(null)
  const goBack = () => {
    if (!backTo || home) return
    setTrail(reachable.slice(0, -1))
    if (backTo.home) return goHome()
    apRef.current?.pause()
    setFoundRow(null)
    restore.current = { key: fileKey(backTo.prId, backTo.path), top: backTo.top }
    dispatch({ type: "selectFile", prId: backTo.prId, path: backTo.path })
    if (backTo.chunk !== undefined) {
      dispatch({ type: "setChunk", prId: backTo.prId, path: backTo.path, chunk: backTo.chunk })
      void core.call("files.focus", { prId: backTo.prId, path: backTo.path, chunkIndex: backTo.chunk }).catch(() => {})
    }
    if (backTo.prId !== prId) switchPr(backTo.prId)
    showPane("diff")
  }
  // Once the diff is there, and has scrolled to its first step as every newly opened one does.
  useEffect(() => {
    if (!shown || restore.current?.key !== key) return
    const { top } = restore.current
    const id = requestAnimationFrame(() => {
      restore.current = null
      const box = document.querySelector(DIFF_SCROLL)
      if (box) box.scrollTop = top
    })
    return () => cancelAnimationFrame(id)
  }, [shown, key, trail])

  // ------------------------------------------------------------------ files of one session

  const [onlySession, setOnlySession] = useState<{ prId: string; sessionId: string; label: string } | null>(null)
  const sessionFilter = onlySession && onlySession.prId === prId ? onlySession : null
  const showSessionFiles = useCallback(
    (sessionId: string, label: string) => {
      if (!prIdRef.current) return
      showPane("files")
      setOnlySession({ prId: prIdRef.current, sessionId, label })
    },
    [showPane],
  )
  const clearSession = useCallback(() => setOnlySession(null), [])

  // ------------------------------------------------------------------ briefs

  const fileBrief: Brief | null = path ? (briefsHook.briefsByPath.get(path) ?? null) : null
  const chunkBrief = useChunkBrief(prId, path, chunkIndex, file?.diffHash)
  const { retry: retryChunk, invalidate: invalidateChunk } = chunkBrief
  const brief = chunkIndex === undefined ? fileBrief : chunkBrief.brief

  // Opening a PR briefs what is missing or out of date. The core reuses the rest.
  const started = useRef(new Set<string>())
  const headSha = view?.details?.headSha
  // Auto-brief when a PR opens, unless it exceeds the auto-brief cap (so huge PRs never spend without confirmation).
  const AUTO_BRIEF_MAX_FILES = 40
  const unbriefedCount = useMemo(() => files.filter((f) => !f.lowTouch).length, [files])
  const needsAutoBriefConfirm =
    Boolean(prId && headSha && model && settings?.prereview.auto && !view?.stale) &&
    unbriefedCount > AUTO_BRIEF_MAX_FILES &&
    briefs?.status === "idle" &&
    (briefs?.done ?? 0) === 0
  const estimatedLines = useMemo(() => files.reduce((n, f) => n + (f.lowTouch ? 0 : f.additions + f.deletions), 0), [files])
  const estimatedTokens = Math.max(1, Math.round((estimatedLines * 45 + unbriefedCount * 1500) / 3.5))
  useEffect(() => {
    if (!prId || !headSha || !model || !settings?.prereview.auto || view?.stale) return
    if (unbriefedCount > AUTO_BRIEF_MAX_FILES) return
    const once = `${prId}\u0000${headSha}`
    if (started.current.has(once)) return
    started.current.add(once)
    void startBriefs()
  }, [prId, headSha, model, settings?.prereview.auto, view?.stale, unbriefedCount, startBriefs])

  // What is really on screen, for autopilot. Not ready while the diff is loading, failed or missing.
  const seen = {
    shown: path ? { path, chunkIndex, diffHash: diffHash ?? "", ready: diffHash !== undefined } : null,
    chunkBriefError: chunkIndex !== undefined ? (chunkBrief.error?.message ?? null) : null,
  }

  // ------------------------------------------------------------------ verdicts by voice

  const note = useRef<TextFieldHandle>(null)
  const spoken = useSpokenReview({
    path,
    own: Boolean(view?.viewer?.isAuthor),
    where: `${key}\u0000${diffHash ?? ""}`,
    noteOpen: composerOpen,
    submitOpen,
    note,
    onShow: showPane,
    onCloseSubmit: () => setSubmitOpen(false),
  })

  // ------------------------------------------------------------------ autopilot

  const autopilot = useAutopilot({
    core,
    prId,
    files,
    order,
    initialPath: view?.pr.autopilotPath,
    activePath: path,
    activeChunkIndex: chunkIndex,
    currentBrief: brief,
    briefsStatus: briefs?.status,
    briefPending: chunkIndex !== undefined && chunkBrief.loading,
    chunks: shown?.chunks,
    config: settings?.autopilot,
    pausedBy: {
      chat: chatBusy,
      changeRequest: composerOpen || Boolean(spoken.asking),
      submit: submitOpen,
      modelPicker: pickerOpen || searching || keysOpen || described || covered || home || reconnecting,
    },
    ...seen,
    onSelectFile: (p) => prId && dispatch({ type: "selectFile", prId, path: p }),
    onSelectChunk: (p, chunk) => {
      if (!prId) return
      dispatch({ type: "setChunk", prId, path: p, chunk })
    },
    // What autopilot does not walk is left for the person: open the first of those, unmarked.
    onFinished: (from) => {
      const left = nextUnwalked(files, order, from)
      if (prId && left) dispatch({ type: "selectFile", prId, path: left })
    },
  })
  const autopilotOn = settings?.autopilot.enabled !== false
  const playing = autopilot.state.status === "playing" || autopilot.state.status === "waiting"

  // Typing anywhere stops autopilot until the person starts it again: the file must not move under them.
  const apRef = useRef<typeof autopilot | null>(null)
  apRef.current = autopilot
  useEffect(() => {
    const onType = (e: Event) => {
      if (!isTextEntry(e.target) || !apRef.current?.state.running) return
      apRef.current.pause(e.target.closest(".mfc-composer") ? "chat" : "manual")
    }
    const events = ["focusin", "keydown", "input", "compositionstart"] as const
    for (const name of events) document.addEventListener(name, onType, true)
    return () => events.forEach((name) => document.removeEventListener(name, onType, true))
  }, [])

  useEffect(() => {
    if (!autopilotOn) apRef.current?.pause()
  }, [autopilotOn])

  const toggleAutopilot = useCallback(() => {
    const ap = apRef.current
    if (!ap || !autopilotOn) return
    if (!ap.state.running) {
      setFoundRow(null)
      if (isTextEntry(document.activeElement)) document.activeElement.blur()
      // On a file autopilot does not walk: go back to where it was.
      const at = ap.state.currentPath
      if (at && at !== pathRef.current) ap.selectFile(at)
    }
    ap.toggle()
  }, [autopilotOn])

  // ------------------------------------------------------------------ selection

  const selectFile = useCallback(
    (next: string) => {
      if (!prId) return
      const target = files.find((f) => f.path === next)
      if (target?.lowTouch || target?.pureRename) apRef.current?.pause()
      if (next !== pathRef.current) rememberRef.current()
      dispatch({ type: "selectFile", prId, path: next })
    },
    [prId, files],
  )

  const handleLeftSelectFile = useCallback(
    (p: string) => {
      if (!view) return
      selectFile(p)
      setPane("diff")
    },
    [view, selectFile],
  )

  const handleAddPr = useCallback(
    async (url: string) => {
      const added = await addPr(url)
      selectPr(added)
    },
    [addPr, selectPr],
  )

  const handleRefreshPr = useCallback(async () => {
    await refreshPr()
    await refetchBriefs()
  }, [refreshPr, refetchBriefs])

  const [toast, setToast] = useState<Toast | null>(null)
  const handleClosePr = useCallback(
    async (id: string, done?: "Approved" | "Uploaded") => {
      const pr = allPrs?.find((p) => p.id === id)
      try {
        const next = await closePr(id)
        if (id === prId) switchPr(homeRef.current ? null : next)
      } catch (err) {
        return setToast({ kind: "error", title: "Could not remove it", description: toAppError(err).message })
      }
      if (pr) {
        const undo = () =>
          void (homeRef.current ? addPr(pr.url) : handleAddPr(pr.url)).catch((err) =>
            setToast({ kind: "error", title: "Could not bring it back", description: toAppError(err).message }),
          )
        setToast({
          kind: "info",
          title: `${done ?? "Removed"} ${pr.repo} #${pr.number}`,
          description: done
            ? `Your ${done === "Approved" ? "review" : "context"} is on ${codeHostOf(pr.url).name}, and the pull request is off your list.`
            : `Only from your list. It is still open on ${codeHostOf(pr.url).name}.`,
          action: { label: done ? "Keep in list" : "Undo", run: undo },
        })
      }
    },
    [closePr, prId, switchPr, allPrs, addPr, handleAddPr],
  )

  const onAutopilotFile = autopilot.state.currentPath === path
  const stepIndex = onAutopilotFile
    ? autopilot.state.stepIndex
    : Math.min(state.steps[key] ?? 0, Math.max(0, (brief?.steps.length ?? 1) - 1))
  const found = foundRow?.key === `${key}\u0000${chunkIndex ?? ""}` ? foundRow : null
  const activeStep: BriefStep | null = found?.step ?? brief?.steps[stepIndex] ?? null
  const selectStep = useCallback(
    (index: number) => {
      setFoundRow(null)
      if (onAutopilotFile) apRef.current?.selectStep(index)
      else if (prId && path) dispatch({ type: "setStep", prId, path, step: index })
    },
    [onAutopilotFile, prId, path],
  )

  const selectConcern = useCallback(
    (concern: number, rows: BriefStep["rows"]) => {
      apRef.current?.pause()
      // A new title each time, so that the same lines are scrolled to again.
      setFoundRow({ key: `${key}\u0000${chunkIndex ?? ""}`, step: { title: `concern ${Date.now()}`, note: "", rows }, concern })
      // Not showPane: in a wide window nothing needs to change, and in a narrow one the diff has to come up.
      setPane("diff")
    },
    [key, chunkIndex],
  )

  // ------------------------------------------------------------------ diff pane callbacks

  const epochRef = useRef(state.epoch)
  epochRef.current = state.epoch
  const onDiffLoaded = useCallback((d: LoadedDiff) => {
    dispatch({
      type: "diffShown",
      diff: { epoch: epochRef.current, prId: d.prId, path: d.path, hash: d.diffHash, chunks: d.chunks, diff: d.diff },
    })
  }, [])
  const onDiffError = useCallback(() => {
    dispatch({ type: "diffFailed", epoch: epochRef.current })
  }, [])
  const handleDiffChunkChange = useCallback(
    (chunk: number) => {
      if (!prId || !path) return
      dispatch({ type: "setChunk", prId, path, chunk })
    },
    [prId, path],
  )

  // ------------------------------------------------------------------ verdicts, commands

  const pathRef = useRef(path)
  pathRef.current = path
  const focusDiff = useRef(false)
  /** Nothing has the focus, or only the verdict button that is about to go. */
  const focusIsFree = () =>
    !document.activeElement || document.activeElement === document.body || Boolean(document.activeElement.closest(".mf-verdicts"))
  const nextPath = useMemo(() => (view && file ? nextUndecided(view.files, order, file.path) : null), [view, order, file])

  const advanceFrom = (from: string) => {
    void refetchView()
    // Only if the person has not gone elsewhere meanwhile, and is not typing there.
    // The change note that was just saved still has focus at this point; it does not count.
    const typing = isTextEntry(document.activeElement) && !document.activeElement.closest(".mf-change-composer")
    if (!prId || pathRef.current !== from || typing) return
    const next = nextUndecided(files, order, from)
    if (!next) return
    focusDiff.current = focusIsFree()
    rememberRef.current()
    dispatch({ type: "selectFile", prId, path: next })
  }
  // Keyboard users continue from the new diff, not from a button that was disabled under them.
  useEffect(() => {
    if (!focusDiff.current || !shown) return
    focusDiff.current = false
    // Asked again: the person may be typing in the chat by now.
    const id = requestAnimationFrame(() => focusIsFree() && document.querySelector<HTMLElement>(".app-diff .diff-scroll")?.focus())
    return () => cancelAnimationFrame(id)
  }, [shown])

  const empty = prs !== undefined && prs.length === 0 && !prId && !prData.checking
  /** When the diff on screen appeared. */
  const arrivedAt = useRef(0)
  useEffect(() => {
    arrivedAt.current = Date.now()
  }, [key, diffHash])

  const approveShown = () => {
    // The next file takes this one's place: a second press must not decide on what nobody has seen.
    if (home || pickerOpen || Date.now() - arrivedAt.current < SEEN_MS || document.querySelector(".mf-modal-backdrop")) return
    if (spoken.asking) spoken.cancel()
    // It may ask about chunks that were not read, and that has to be on screen.
    if (file?.large) showPane("files")
    document.querySelector<HTMLButtonElement>("button[data-voice=approve]")?.click()
  }

  useCommands({
    blocked: covered || submitOpen || keysOpen,
    searching,
    onSearch: () => setSearching((open) => !open),
    onSettings: () => !submitOpen && !keysOpen && onOpenSettings(),
    onNewPr: () => {
      if (home) return homeSearch.current?.focus()
      showPane("files")
      leftPane.current?.openAddPr()
    },
    onBack: goBack,
    onTogglePanel: (side) => !home && !empty && togglePanel(side),
    onFind: () => {
      if (home) return
      showPane("files")
      leftPane.current?.focusFilter()
    },
    onApprove: approveShown,
    onRequestChanges: () => {
      if (home) return
      showPane("files")
      const buttons = document.querySelectorAll<HTMLButtonElement>(".mf-verdicts__btns button.mf-btn--danger")
      buttons[0]?.click()
    },
  })

  // ------------------------------------------------------------------ search

  /** Once what was opened is on screen, the keyboard goes there too. */
  const focusOn = (selector: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus())
  const openHit = (hit: SearchHit) => {
    if (!prId) return
    // Also for a line of the file that is open: it scrolls away from what was being read.
    rememberRef.current()
    goTo({ path: hit.path, chunk: hit.chunkIndex })
    if (hit.kind === "diff" && hit.row !== undefined) {
      // A new title each time, so that the same line is scrolled to again.
      setFoundRow({
        key: `${fileKey(prId, hit.path)}\u0000${hit.chunkIndex ?? ""}`,
        step: { title: `found ${Date.now()}`, note: "", rows: [[hit.row, hit.row]] },
      })
      showPane("diff")
      return void focusOn(".app-diff .diff-scroll, .app-diff .chunk-stack")
    }
    showPane("brief")
    showTab(hit.kind === "chat" ? "chat" : "brief", fileKey(prId, hit.path))
    foundMessage.current = hit.messageId ?? null
  }
  const foundMessage = useRef<string | null>(null)
  // The other file's messages arrive after the move.
  useEffect(() => {
    if (searching || !foundMessage.current) return
    const until = Date.now() + 3000
    const look = setInterval(() => {
      const id = foundMessage.current
      const message = id && document.querySelector<HTMLElement>(`.app-chat [data-id="${CSS.escape(id)}"]`)
      if (message) message.scrollIntoView({ block: "center" })
      if (message || !id || Date.now() > until) {
        foundMessage.current = null
        clearInterval(look)
      }
    }, 80)
    return () => clearInterval(look)
  }, [searching])

  // Keep the active walkthrough step in view inside the brief.
  useEffect(() => {
    const box = document.querySelector<HTMLElement>(".app-brief")
    const step = box?.querySelector<HTMLElement>('[aria-current="step"]')
    if (!box || !step || stepIndex === 0) return
    const outer = box.getBoundingClientRect()
    const inner = step.getBoundingClientRect()
    if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom + 8
    else if (inner.top < outer.top) box.scrollTop -= outer.top - inner.top + 8
  }, [stepIndex, key, tab])

  const askWhy = useCallback(
    ({ path: asked }: AskWhyContext) => {
      apRef.current?.pause("chat")
      showPane("brief")
      const field = document.querySelector<HTMLTextAreaElement>(".app-chat .mfc-input")
      if (!field) return
      field.focus()
      // Typed, not sent: the person decides whether to spend the tokens.
      if (!field.value) document.execCommand?.("insertText", false, `Why did the agent change ${asked}?`)
    },
    [showPane],
  )

  // ------------------------------------------------------------------ moving by chat

  const [notice, setNotice] = useState<{ key: string; text: string; action?: { label: string; run(): void } } | null>(null)
  const [cameFrom, setCameFrom] = useState<(Place & { prId: string }) | null>(null)
  const placeKey = (p: string, chunk?: number) => `${prId}\u0000${p}\u0000${chunk ?? ""}`
  const here = placeKey(path ?? "", chunkIndex)

  const goTo = (to: Place) => {
    if (!prId || !path) return
    setHome(false)
    if (to.path !== path) selectFile(to.path)
    const large = files.find((f) => f.path === to.path)?.large
    if (large && to.chunk !== undefined) {
      const chunk = to.chunk
      rememberRef.current()
      dispatch({ type: "setChunk", prId, path: to.path, chunk })
      void core.call("files.focus", { prId, path: to.path, chunkIndex: chunk }).catch(() => {})
    }
    setCameFrom({ prId, path, chunk: chunkIndex })
  }

  // ------------------------------------------------------------------ comments on lines

  const lineComments = useLineComments({
    core,
    prId,
    path,
    headSha,
    diff: shown?.diff ?? null,
    context: view?.remoteContext,
    drafts,
    onStart: () => {
      if (apRef.current?.state.running) apRef.current.pause()
      showPane("brief")
      showTab("comments")
    },
    onOpen: () => {
      showPane("brief")
      showTab("comments")
    },
  })

  // Once for what there is: what cannot be judged stays in view, and is not paid for again and again.
  const judged = useRef(new Set<string>())
  const { unjudged } = lineComments.imported
  useEffect(() => {
    if (!prId || !headSha || !unjudged || !model || !settings?.prereview.auto || view?.stale) return
    const once = `${prId}\u0000${headSha}\u0000${lineComments.said}`
    if (judged.current.has(once)) return
    judged.current.add(once)
    core.call("comments.judge", { prId }).catch((err) => console.warn("comments not judged", toAppError(err).code))
  }, [core, prId, headSha, unjudged, lineComments.said, model, settings?.prereview.auto, view?.stale])
  const showLine = (item: LineItem) => {
    if (!prId || !path || item.row === undefined) return
    const row = item.row
    const chunk =
      chunkIndex === undefined ? undefined : shown?.chunks.find((c) => c.ranges.some(([from, to]) => row >= from && row < to))?.index
    lineComments.setActive(item.key)
    if (chunk !== undefined && chunk !== chunkIndex) goTo({ path, chunk })
    setFoundRow({ key: `${key}\u0000${chunk ?? chunkIndex ?? ""}`, step: { title: `comment ${Date.now()}`, note: "", rows: [[row, row]] } })
    showPane("diff")
    focusOn(DIFF_LINES)
  }
  const stepComment = (by: 1 | -1) => {
    const pinned = lineComments.items.filter((i) => i.row !== undefined)
    if (!pinned.length) return
    const at = pinned.findIndex((i) => i.key === lineComments.active)
    showTab("comments")
    showLine(pinned[at < 0 ? (by > 0 ? 0 : pinned.length - 1) : (at + by + pinned.length) % pinned.length]!)
  }

  /** Does what was asked in the chat, and says so there. */
  const move = (m: ReviewMove) => {
    const say = (text: string) => setNotice({ key: here, text })
    if (!prId || !path) return
    if (!autopilotOn && (m.action === "pause" || m.action === "play")) return say("Autopilot is turned off in Settings, under Review.")
    if (m.action === "pause") {
      autopilot.pause()
      return say("Autopilot is paused.")
    }
    if (m.action === "play") {
      if (!autopilot.state.running) toggleAutopilot()
      return say("Autopilot is on. Typing pauses it.")
    }
    if (m.action === "next_step" || m.action === "previous_step") {
      const count = brief?.steps.length ?? 0
      const next = stepIndex + (m.action === "next_step" ? 1 : -1)
      if (next < 0 || next >= count)
        return say(!count ? "This brief has no steps yet." : next < 0 ? "This is the first step." : "This is the last step.")
      selectStep(next)
      return say(`Step ${next + 1} of ${count}.`)
    }
    const to = destination(m, {
      files,
      order,
      path,
      chunk: chunkIndex,
      chunkCount: shown?.chunks.length ?? file?.progress?.total ?? 0,
      previous: cameFrom?.prId === prId ? cameFrom : null,
    })
    if (typeof to === "string") return say(to)
    goTo(to)
    const target = files.find((f) => f.path === to.path)
    const chunk = target?.large ? (to.chunk ?? state.chunks[fileKey(prId, to.path)] ?? target.progress?.current ?? 0) : undefined
    const undecided = to.path !== path && file && !file.lowTouch && !file.pureRename && (!file.verdict || file.verdictStale)
    setNotice({
      key: placeKey(to.path, chunk),
      text:
        to.path === path
          ? chunk === undefined
            ? "This file is already open."
            : `Chunk ${chunk + 1}.`
          : undecided
            ? `Left ${path} undecided.`
            : `Moved here from ${path}.`,
      action: { label: "Go back", run: () => latestMove.current({ action: "back" }) },
    })
    if (m.thenAsk) followUp.current = { place: fileKey(prId, to.path), text: m.thenAsk }
  }
  /**
   * A question the model passed on with a move. The model may have it from the pull request rather
   * than from the person, so it is only typed out, in the new file's field, and never sent.
   */
  const followUp = useRef<{ place: string; text: string } | null>(null)
  useEffect(() => {
    const next = followUp.current
    followUp.current = null
    if (next?.place === key) chatPane.current?.insert(next.text)
  })
  const latestMove = useRef(move)
  latestMove.current = move

  // Ready beforehand: a page may only be opened right as the key is pressed, not after waiting.
  const prUrl = view?.pr.url
  const [digest, setDigest] = useState<{ of: string; is: string } | null>(null)
  useEffect(() => {
    if (!prUrl || !path) return
    let stale = false
    void pathDigest(prUrl, path).then((is) => !stale && setDigest({ of: `${prUrl} ${path}`, is }))
    return () => {
      stale = true
    }
  }, [prUrl, path])
  const openPage = (what: "line" | "file") => {
    if (!prUrl || !path) return
    const line = what === "line" ? diffMover.current?.line() : undefined
    openExternal(
      pageOf({
        prUrl,
        headSha,
        path,
        removed: file?.status === "removed",
        digest: digest?.of === `${prUrl} ${path}` ? digest.is : undefined,
        line,
      }),
    )
  }
  const latestOpenPage = useRef(openPage)
  latestOpenPage.current = openPage
  // It could be read, so the person is signed in there.
  const readFrom = view?.details && prUrl ? codeHostOf(prUrl).host : undefined
  useEffect(() => {
    if (readFrom) trustCodeHost(readFrom)
  }, [readFrom])
  const hostName = prUrl ? codeHostOf(prUrl).name : "GitHub"

  const onOpenSettingsRef = useRef(onOpenSettings)
  onOpenSettingsRef.current = onOpenSettings
  const hasActiveFile = Boolean(prId && path)
  const isAuthor = Boolean(view?.viewer?.isAuthor)
  const isAutopilotRunning = autopilot.state.running

  // Approving is left out on purpose: a list is too easy to run by accident.
  const searchActions = useMemo<SearchAction[]>(() => {
    const press = (selector: string) => () => document.querySelector<HTMLButtonElement>(selector)?.click()
    const list: SearchAction[] =
      hasActiveFile && !home
        ? [
            { name: "Read the pull request's description", run: () => setDescribed(true) },
            {
              name: "Next file that needs a look",
              keys: letters ? "J" : undefined,
              run: () => latestMove.current({ action: "next_file" }),
            },
            ...(autopilotOn
              ? [
                  {
                    name: isAutopilotRunning ? "Pause autopilot" : "Start autopilot",
                    keys: letters ? "Space" : undefined,
                    run: toggleAutopilot,
                  },
                ]
              : []),
            ...(isAuthor
              ? [
                  {
                    name: "Flag this file for colleagues",
                    keys: "⇧⌘M",
                    run: () => (showPane("files"), press("button[data-voice=changes]")()),
                  },
                  { name: "Upload context", run: () => (showPane("files"), press("button[data-voice=open-submit]")()) },
                ]
              : [
                  {
                    name: "Request changes on this file",
                    keys: "⇧⌘M",
                    run: () => (showPane("files"), press("button[data-voice=changes]")()),
                  },
                  { name: "Submit review", run: () => (showPane("files"), press("button[data-voice=open-submit]")()) },
                ]),
            {
              name: "Comment on the current line or selection",
              keys: letters ? "a" : undefined,
              run: () => (showPane("diff"), requestAnimationFrame(() => diffMover.current?.comment())),
            },
            {
              name: "Show the whole file, or the diff",
              keys: letters ? "f" : undefined,
              run: () => (showPane("diff"), fullFile.current?.()),
            },
            {
              name: "Show more lines around this change",
              keys: letters ? "e" : undefined,
              run: () => (showPane("diff"), requestAnimationFrame(() => diffMover.current?.more())),
            },
            { name: `Open this line on ${hostName}`, keys: letters ? "o" : undefined, run: () => latestOpenPage.current("line") },
            { name: `Open this file on ${hostName}`, keys: letters ? "O" : undefined, run: () => latestOpenPage.current("file") },
            ...(chunkIndex === undefined
              ? []
              : [
                  {
                    name: "Mark this chunk reviewed",
                    keys: letters ? "r" : undefined,
                    run: () => (showPane("diff"), markChunk.current?.()),
                  },
                ]),
            ...(chatOff
              ? []
              : [
                  {
                    name: "Ask about this file",
                    keys: letters ? "T" : undefined,
                    run: () => (showPane("brief"), focusOn(".app-chat .mfc-input")),
                  },
                ]),
          ]
        : []
    list.push(
      {
        name: "Review a pull request by link",
        keys: "⌘N",
        run: () => (homeRef.current ? homeSearch.current?.focus() : (showPane("files"), leftPane.current?.openAddPr())),
      },
      { name: "All your pull requests", run: () => !homeRef.current && goHome() },
      { name: "Choose the reviewer model", run: () => onOpenSettingsRef.current("models") },
      { name: "Choose the chat model", run: () => onOpenSettingsRef.current("models") },
      { name: "Keyboard shortcuts", keys: letters ? "?" : undefined, run: () => setKeysOpen(true) },
    )
    return list
  }, [
    hasActiveFile,
    home,
    letters,
    autopilotOn,
    isAutopilotRunning,
    isAuthor,
    toggleAutopilot,
    showPane,
    hostName,
    chunkIndex,
    chatOff,
    goHome,
  ])

  useEvent("review.move", (e) => {
    // Only from the place it was asked in: the person may have gone elsewhere while waiting.
    if (e.prId !== prId || e.path !== path || e.chunkIndex !== chunkIndex) return
    const active = document.activeElement
    const typing =
      Boolean(document.querySelector<HTMLTextAreaElement>(".app-chat .mfc-input")?.value.trim()) ||
      (isTextEntry(active) && !active.closest(".mfc-composer"))
    if (!typing && !composerOpen && !submitOpen && !covered && !home && !pickerOpen && !searching && !keysOpen && !spoken.asking)
      return move(e.move)
    setNotice({
      key: here,
      text: "Ready to move when you are done here.",
      action: { label: "Go now", run: () => latestMove.current(e.move) },
    })
  })
  const onCommand = (text: string) => {
    const m = parseCommand(text, files)
    if (m) move(m)
    else setNotice(null)
    return m !== null
  }

  // ------------------------------------------------------------------ keys without ⌘

  const diffMover = useRef<DiffMover>(null)
  const markChunk = useRef<() => void>(null)
  const fullFile = useRef<() => void>(null)
  const [selection] = useState(createLineSelection)
  const DIFF_LINES = ".app-diff .chunk-card.current .diff-scroll, .app-diff .diff-scroll, .app-diff .chunk-stack"
  const leaveField = () => {
    if (isTextEntry(document.activeElement)) document.activeElement.blur()
    document.querySelector<HTMLElement>(DIFF_LINES)?.focus({ preventScroll: true })
  }
  /** Also with the letter keys off, and where a narrow window shows the chat in place of the diff. */
  const leaveChat = () => {
    showPane("diff")
    leaveField()
  }
  /** The file to approve as soon as its last chunk is stored as read. */
  const approveOnceRead = useRef<string | null>(null)
  const unreadChunks = file?.large ? (shown?.chunks ?? []).filter((c) => !file.progress?.reviewed.includes(c.index)) : []
  useEffect(() => {
    if (approveOnceRead.current !== key || !shown || unreadChunks.length) return
    approveOnceRead.current = null
    // It opens the pane with the buttons, which cannot be done from within an effect.
    queueMicrotask(approveShown)
  })
  /**
   * n after the last step: the chunk is read, or the file approved, and the next one opens. Only for
   * the key. "Next step" in the chat may come from the model, which must not decide anything.
   */
  const finishFile = () => {
    if (!file || !shown) return
    if (composerOpen) return setNotice({ key: here, text: "Save or cancel your note on this file first." })
    // Requested changes stay, also when the file has changed since: that is for the person to decide.
    const decided = file.verdict && (!file.verdictStale || file.verdict.verdict === "changes")
    if (file.lowTouch || file.pureRename || decided) return move({ action: "next_file" })
    if (Date.now() - arrivedAt.current < SEEN_MS) return
    if (!unreadChunks.length) return approveShown()
    if (unreadChunks.every((c) => c.index === chunkIndex)) approveOnceRead.current = key
    markChunk.current?.()
  }
  useLetterKeys({
    on: letters && !covered && !submitOpen && !searching && !pickerOpen && !keysOpen && !spoken.asking,
    onLeaveField: leaveField,
    onAction: (action) => {
      if (action.do === "help") return setKeysOpen(true)
      if (action.do === "search") return setSearching(true)
      if (!prId || !path || home) return
      approveOnceRead.current = null
      if (action.do === "autopilot") return toggleAutopilot()
      if (action.do === "brief" || action.do === "comments" || action.do === "chat") {
        showPane("brief")
        return showTab(action.do)
      }
      if (action.do === "pin") return stepComment(action.by)
      if (action.do === "unselect") return diffMover.current?.select(false)
      if (action.do === "select") {
        showPane("diff")
        return diffMover.current?.select()
      }
      if (action.do === "markChunk") {
        if (!markChunk.current) return
        showPane("diff")
        return markChunk.current()
      }
      if (action.do === "more" || action.do === "fullFile") {
        showPane("diff")
        return action.do === "more" ? diffMover.current?.more() : fullFile.current?.()
      }
      if (action.do === "openLine") return openPage("line")
      if (action.do === "openFile") return openPage("file")
      if (action.do === "comment") {
        // Before the diff is hidden in a narrow window: the line is taken from what is in view.
        showPane("diff")
        return diffMover.current?.comment()
      }
      if (action.do === "ask") {
        if (chatOff) return
        showPane("brief")
        return document.querySelector<HTMLElement>(".app-chat .mfc-input")?.focus()
      }
      if (action.do === "diff") {
        // The page must not turn while someone is reading along by hand.
        if (autopilot.state.running) autopilot.pause()
        showPane("diff")
        return diffMover.current?.move(action.move)
      }
      if (action.do !== "review") return
      // Left in the file list or on a chunk's title, j and k would go on moving there.
      const active = document.activeElement
      if (active instanceof HTMLElement && active.closest(".files, .mf-chunk-head-btn")) active.blur()
      const steps = brief?.steps.length ?? 0
      if (action.move.action === "next_step" && steps > 0 && stepIndex === steps - 1) return finishFile()
      move(action.move)
    },
  })

  // ------------------------------------------------------------------ voice

  const [voiceSource] = useState(createVoiceSource)
  const chatPane = useRef<ChatHandle>(null)
  const names = useMemo(() => spokenNames(files), [files])
  const mayListen =
    !voiceOff &&
    Boolean(prId && path) &&
    !covered &&
    !home &&
    !pickerOpen &&
    !searching &&
    !keysOpen &&
    (spoken.mode !== null || (!submitOpen && !composerOpen))
  const heardByKey = useRef(false)
  const voice = useVoice({
    source: voiceSource,
    handsFree: settings?.voice.handsFree ?? false,
    onHandsFree: (handsFree) => onVoice({ handsFree }),
    microphone: settings?.voice.microphone ?? null,
    onMicrophone: (microphone) => onVoice({ microphone }),
    allowed: mayListen,
    words: names,
    onUtterance(text, dictating, byKey) {
      heardByKey.current = byKey
      const typing = isTextEntry(document.activeElement)
      const done = spoken.hear(text, byKey)
      // Text put into a field takes the focus there, where the next V would be typed.
      // A note is saved by holding V, also when it was dictated hands-free.
      if ((byKey || (letters && spoken.mode === "note" && !typing)) && isTextEntry(document.activeElement)) leaveField()
      if (done !== null) return done
      // Commands work in either mode. Anything else is dropped here unless it is being dictated.
      const m = parseSpoken(text, files)
      if (m) {
        // Moving on takes back a question that was still open.
        if (spoken.asking) spoken.cancel()
        return move(m)
      }
      // A follow-up may be waiting in the field without any dictation.
      if (isSend(text) && chatPane.current?.hasText()) {
        chatPane.current.submit()
        return voice.stopDictation()
      }
      if (!dictating) return `Heard “${text}”, not a command`
      if (isSend(text)) return voice.stopDictation()
      chatPane.current?.insert(text)
      if (byKey) leaveField()
    },
  })
  const sendWhenHeard = useRef(false)
  const sendSaid = () => {
    if (chatPane.current?.hasText()) chatPane.current.submit()
    leaveField()
  }
  usePushToTalk({
    on: letters && mayListen,
    inDialog: spoken.mode === "submit",
    press: () => {
      sendWhenHeard.current = false
      voice.press()
    },
    release: voice.release,
    onEnter: () => {
      if (spoken.mode || spoken.asking) return
      // Enter is quicker than the last words.
      if (voice.talking === "no") sendSaid()
      else sendWhenHeard.current = true
    },
  })
  const sendHeard = useEffectEvent(sendSaid)
  useEffect(() => {
    if (voice.talking !== "no" || !sendWhenHeard.current) return
    sendWhenHeard.current = false
    sendHeard()
  }, [voice.talking])
  // A note that was opened by holding V takes the focus just after it appears.
  useEffect(() => {
    if (spoken.mode !== "note" || !heardByKey.current) return
    const timer = setTimeout(leaveField)
    return () => clearTimeout(timer)
  }, [spoken.mode])

  const checking = prs?.length === 0 && prData.checking

  const briefsDone = briefs?.done
  const briefsTotal = briefs?.total
  const briefProgress = useMemo(
    () => (briefsDone === undefined || briefsTotal === undefined ? undefined : { done: briefsDone, total: briefsTotal }),
    [briefsDone, briefsTotal],
  )
  const handleRebrief = useCallback(
    () => (model ? void rebrief().then(invalidateChunk) : onSetup(2)),
    [model, rebrief, invalidateChunk, onSetup],
  )
  // Neither retrying nor generating forces: only the confirmed "Re-brief all" pays again.
  const handleBriefRetry = useCallback(() => {
    if (chunkIndex !== undefined) void retryChunk()
    else if (briefsLoadError) void refetchBriefs()
    else void startBriefs()
  }, [chunkIndex, retryChunk, briefsLoadError, refetchBriefs, startBriefs])
  const handleBriefGenerate = useCallback(() => {
    if (!model) onSetup(2)
    else if (chunkIndex !== undefined) void retryChunk()
    else void startBriefs()
  }, [model, onSetup, chunkIndex, retryChunk, startBriefs])
  const handleRetryList = useCallback(() => void refetchList(), [refetchList])
  const handleRetryView = useCallback(() => void refetchView(), [refetchView])
  const handleOpenSettingsRoot = useCallback(() => onOpenSettings(), [onOpenSettings])
  const handleOpenSearch = useCallback(() => setSearching(true), [])
  const handleOpenKeys = useCallback(() => setKeysOpen(true), [])
  const openDescription = useCallback(() => setDescribed(true), [])
  const reviewing = !home && Boolean(file)
  const shownPanels = useMemo(() => ({ files: !panels.files.hidden, brief: !panels.brief.hidden }), [panels])

  const flagged = Boolean(view?.remoteContext?.flags?.some((f) => f.path === path))
  const fromAuthor = (flagged ? 1 : 0) + (view?.remoteContext?.note ? 1 : 0)
  const commentCount = fromAuthor + lineComments.items.filter((i) => !i.thread?.irrelevant).length
  const commentsTab = path && (
    <div className="mfc-list" role="region" aria-label="Comments on this file" tabIndex={0}>
      <div className="mfc-content">
        <AuthorComments context={view?.remoteContext} path={path} />
        <LineComments
          state={lineComments}
          drafts={drafts}
          own={isAuthor}
          host={hostName}
          onOpenExternalUrl={openExternal}
          onShow={showLine}
          onDone={() => {
            showPane("diff")
            leaveField()
          }}
          onDelete={(item) => {
            const deleted = item.own!
            void lineComments.remove(item)
            setNotice({
              key: here,
              text: `Deleted your comment on line ${item.line}.`,
              action: { label: "Undo", run: () => (setNotice(null), void lineComments.restore(deleted)) },
            })
          }}
        />
        {fromAuthor + lineComments.items.length === 0 && !lineComments.resolved.length && !lineComments.draft && (
          <p className="mfc-state">No comments on this file. Click the + beside a line{letters ? ", or press a," : ""} to write one.</p>
        )}
      </div>
    </div>
  )
  const briefTab = prId && path && (
    <div className="app-brief" key={key}>
      {settings && !model && brief && (
        <NoticeBanner
          variant="info"
          title="No reviewer model"
          action={
            <Button size="sm" onClick={() => onSetup(2)}>
              Choose a model
            </Button>
          }
        >
          New briefs and chat need one.
        </NoticeBanner>
      )}
      {needsAutoBriefConfirm && (
        <NoticeBanner
          variant="warn"
          title={`Large pull request (${unbriefedCount.toLocaleString()} files)`}
          action={
            <Button size="sm" variant="primary" onClick={() => void startBriefs()}>
              Brief all {unbriefedCount.toLocaleString()} files
            </Button>
          }
        >
          Auto-briefing is paused above {AUTO_BRIEF_MAX_FILES} files to avoid unexpected spend (roughly ~{estimatedTokens.toLocaleString()}{" "}
          tokens).
        </NoticeBanner>
      )}
      <BriefPane
        brief={brief}
        briefsStatus={briefs?.status ?? "idle"}
        progress={briefProgress}
        briefsError={briefsHook.error?.message ?? briefs?.error ?? null}
        chunkIndex={chunkIndex}
        chunkLoading={chunkIndex !== undefined && chunkBrief.loading}
        chunkError={chunkIndex !== undefined ? (chunkBrief.error?.message ?? null) : null}
        remoteContext={view?.remoteContext}
        withoutContext={Boolean(view && view.sessions.length === 0 && !view.remoteContext)}
        activeStepIndex={stepIndex}
        onSelectStep={selectStep}
        onSelectConcern={selectConcern}
        activeConcern={found?.concern ?? null}
        onRebrief={handleRebrief}
        onRetry={handleBriefRetry}
        loading={briefsHook.loading && !briefs}
        onGenerate={handleBriefGenerate}
        noModel={Boolean(settings && !model)}
        onOpenExternalUrl={openExternal}
      />
    </div>
  )

  return (
    <div
      className="window app-window"
      inert={covered}
      style={panelStyle}
      data-no-autopilot={!autopilotOn || undefined}
      data-no-files={panels.files.hidden || undefined}
      data-no-brief={panels.brief.hidden || undefined}
    >
      <Titlebar
        view={view}
        reconnecting={reconnecting}
        onOpenSettings={handleOpenSettingsRoot}
        updates={updates}
        onSearch={handleOpenSearch}
        onKeys={handleOpenKeys}
        home={canHome ? home : undefined}
        onHome={goHome}
        onDescription={openDescription}
        panels={reviewing ? shownPanels : undefined}
        onTogglePanel={togglePanel}
        backTo={backLabel}
        onBack={goBack}
        model={
          <ModelPickerPopover
            value={model}
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            placement="bottom"
            align="end"
            onChange={onChooseModel}
            onManageConnections={() => onOpenSettings("models")}
          />
        }
      />
      {home && prs && (
        <HomeScreen
          prs={prs}
          theirs={prData.theirs}
          introduce={introduce}
          onIntroduced={() => {
            setHome(true)
            introducedRef.current()
          }}
          hasModel={settings ? Boolean(model) : undefined}
          letters={letters}
          autopilot={autopilotOn}
          onChooseModel={() => onSetup(2)}
          onOpenPr={selectPr}
          onOpenUrl={handleAddPr}
          onKeepUrl={addPr}
          onRemovePr={(id) => void handleClosePr(id)}
          searchRef={homeSearch}
        />
      )}
      <nav className="app-panes" aria-label="Panes" hidden={home}>
        {PANES.map(([id, label]) => (
          <button key={id} type="button" data-pane={id} aria-pressed={pane === id} onClick={() => setPane(id)}>
            {label}
          </button>
        ))}
      </nav>
      <div className="review" data-pane={pane} hidden={home} ref={reviewBox}>
        <LeftPane
          ref={leftPane}
          shortcuts={false}
          prs={prs}
          prsLoading={prData.prsLoading}
          checking={checking}
          prsError={prData.prsError}
          selectedPrId={prId}
          onSelectPr={selectPr}
          prView={view}
          prViewLoading={prData.viewLoading}
          prViewError={prData.viewError}
          briefs={briefs?.briefs}
          order={order}
          selectedFilePath={path}
          onSelectFile={handleLeftSelectFile}
          session={sessionFilter}
          onClearSession={clearSession}
          autopilotPath={!autopilotOn ? null : autopilot.state.running ? autopilot.state.currentPath : (view?.pr.autopilotPath ?? null)}
          refreshing={prData.refreshing}
          onAddPr={handleAddPr}
          onRefreshPr={handleRefreshPr}
          onClosePr={(id) => handleClosePr(id)}
          onRetryList={handleRetryList}
          onRetryView={handleRetryView}
          onOpenSettings={onOpenSettings}
          footer={
            prId && view && file ? (
              <VerdictBar
                key={prId}
                prId={prId}
                host={hostName}
                file={file}
                files={view.files}
                diffHash={diffHash}
                nextPath={nextPath}
                isSelfReview={Boolean(view.viewer?.isAuthor)}
                draftStore={drafts}
                noteRef={note}
                onVerdictChanged={(verdict) => (verdict ? advanceFrom(file.path) : void refetchView())}
                onOpenSubmit={() => {
                  submitted.current = { shownHeadSha: headSha, shownFiles: view.files }
                  setSubmitOpen(true)
                }}
                onClosePr={view.pr.submittedReview ? () => void handleClosePr(prId) : undefined}
                onRequestChangesOpenChange={setComposerOpen}
              />
            ) : null
          }
        />

        {checking ? (
          <main className="review-middle app-looking" role="status">
            Looking for your pull requests…
          </main>
        ) : empty ? (
          <main className="review-middle app-welcome">
            <SetupWelcome
              model={settings ? model : undefined}
              covered={covered}
              onSetup={onSetup}
              onAddPr={() => leftPane.current?.openAddPr()}
              onOpenAgents={() => onOpenSettings("agents")}
            />
          </main>
        ) : (
          <div className="app-diff" data-mark={found?.concern !== undefined ? "concern" : undefined}>
            <DiffPane
              prId={path ? prId : null}
              file={file}
              brief={fileBrief}
              activeStep={activeStep}
              activeChunkIndex={chunkIndex}
              onDiffLoaded={onDiffLoaded}
              onDiffError={onDiffError}
              onChunkChange={handleDiffChunkChange}
              onAskWhy={chatOff ? undefined : askWhy}
              onShowSessionFiles={showSessionFiles}
              prUrl={view?.pr.url}
              headSha={headSha}
              onOpenExternalUrl={openExternal}
              mover={diffMover}
              markChunk={markChunk}
              fullFile={fullFile}
              comments={lineComments.diff}
              selection={selection}
            />
            {prId && file && !empty && (
              <BlameBar prId={prId} headSha={headSha} file={file} selection={selection} letters={letters} onOpen={openExternal} />
            )}
          </div>
        )}

        {autopilotOn && file && !empty && (
          <div className="app-autopilot">
            <AutopilotBar
              state={autopilot.state}
              clock={autopilot.clock}
              onToggle={toggleAutopilot}
              onPrev={() => (setFoundRow(null), autopilot.prevStep())}
              onNext={() => (setFoundRow(null), autopilot.nextStep())}
              onRestart={autopilot.restartFile}
            />
          </div>
        )}

        <aside className="review-right" aria-label="Brief and comments">
          {prId && path ? (
            <>
              <div className="app-chat">
                <ChatPane
                  key={prId}
                  core={core}
                  prId={prId}
                  path={path}
                  chunkIndex={chunkIndex}
                  model={chatModel ?? undefined}
                  off={
                    chatOff && (
                      <>
                        {chatOff}{" "}
                        <button type="button" className="mfc-small" onClick={() => onOpenSettings("models")}>
                          Choose a chat model
                        </button>
                      </>
                    )
                  }
                  onOpenFile={(p) => files.some((f) => f.path === p) && selectFile(p)}
                  onOpenLink={openExternal}
                  onSend={() => {
                    autopilot.pause("chat")
                    showTab("chat")
                  }}
                  onBusyChange={setChatBusy}
                  onLeave={leaveChat}
                  onCommand={onCommand}
                  handle={chatPane}
                  tools={<VoiceButtons voice={voice} holdKey={letters} />}
                  caption={<VoiceCaption voice={voice} />}
                  notice={notice?.key === here ? notice : null}
                  frame={(messages, count) => (
                    <Tabs
                      className="app-tabs"
                      aria-label="About this file"
                      activeId={tab}
                      onChange={(id) => showTab(id as Tab)}
                      items={[
                        { id: "brief", label: "Brief", content: briefTab },
                        {
                          id: "comments",
                          label: "Comments",
                          badge: <Count count={commentCount} flagged={flagged} />,
                          content: commentsTab,
                        },
                        { id: "chat", label: "Chat", badge: <Count count={count} />, content: messages },
                      ]}
                    />
                  )}
                  hint={playing ? "Sending pauses autopilot" : undefined}
                />
              </div>
            </>
          ) : null}
        </aside>
        {reviewing && !panels.files.hidden && (
          <PanelEdge side="files" box={reviewBox} onWidth={(width) => changePanel("files", { width })} />
        )}
        {reviewing && !panels.brief.hidden && (
          <PanelEdge side="brief" box={reviewBox} onWidth={(width) => changePanel("brief", { width })} />
        )}
      </div>

      {prId && (
        <SubmitDialog
          key={prId}
          open={submitOpen}
          prId={prId}
          draftStore={drafts}
          onClose={() => setSubmitOpen(false)}
          // Off the list once nothing is left to do on it. After a request for changes, or half an upload, something is.
          onReviewPublished={({ event }) => void (event === "APPROVE" ? handleClosePr(prId, "Approved") : refetchView())}
          onContextPublished={({ resolved, commentsError }) =>
            void (resolved && !commentsError ? handleClosePr(prId, "Uploaded") : refetchView())
          }
          // The head and files of the PR on screen, not of the plan the dialog fetches.
          {...submitted.current}
        />
      )}
      {searching && (
        <SearchPalette
          prId={view ? prId : null}
          files={files}
          order={order}
          prs={prs ?? []}
          own={Boolean(view?.viewer?.isAuthor)}
          actions={searchActions}
          onClose={() => setSearching(false)}
          onOpenFile={(p) => {
            goTo({ path: p })
            showPane("diff")
            focusOn(".app-diff .diff-scroll, .app-diff .chunk-stack")
          }}
          onOpenPr={selectPr}
          onAddPr={handleAddPr}
          onOpenSettings={onOpenSettings}
          onOpenHit={openHit}
        />
      )}
      <Description
        view={view}
        host={hostName}
        open={described && !home}
        onClose={() => setDescribed(false)}
        onOpenExternalUrl={openExternal}
      />
      <Shortcuts
        autopilot={autopilotOn}
        chat={!chatOff}
        open={keysOpen}
        letters={letters}
        own={Boolean(view?.viewer?.isAuthor)}
        onClose={() => setKeysOpen(false)}
      />
      <SpokenPrompt spoken={spoken} caption={voice.caption} />
      <Toasts notice={toast} />
    </div>
  )
}
