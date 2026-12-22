/** The three panes, the verdict bar and the submit dialog, all reading one selection. */
import type { Brief, BriefStep, FileRow, ModelRef, PRView, ReviewMove, SearchHit, Settings } from "@meatfirewall/shared"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { CoreProvider, onCoreRestarted, useCore, useEvent, useQuery } from "../bridge/index.tsx"
import { Button, NoticeBanner, Tabs } from "../components/index.ts"
import { AutopilotBar, BriefPane, useAutopilot } from "../review/brief/index.ts"
import { AuthorComments, browserStorage, ChatPane, createDraftStore, type ChatHandle, type TextFieldHandle } from "../review/chat/index.ts"
import { DiffPane, type AskWhyContext, type DiffMover } from "../review/diff/index.ts"
import { LeftPane, type LeftPaneHandle } from "../review/files/index.ts"
import { SubmitDialog, VerdictBar } from "../review/submit/index.ts"
import { ModelPickerPopover } from "../model-picker/index.ts"
import { useChatBusy } from "./chatBusy.ts"
import { createVoiceSource, watchDiff } from "./client.ts"
import { useCommands } from "./commands.ts"
import { openExternal } from "./external.ts"
import { useLetterKeys } from "./letterKeys.ts"
import { Shortcuts } from "./Shortcuts.tsx"
import { destination, nextUndecided, parseCommand, type Place } from "./moves.ts"
import { fileKey, initialReviewState, reviewReducer, shownFor, type ShownDiff } from "./reviewState.ts"
import { isTextEntry } from "./textEntry.ts"
import { SearchPalette, type SearchAction } from "./SearchPalette.tsx"
import { Titlebar, Toasts } from "./Titlebar.tsx"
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
  reconnecting: boolean
  updates: Updates
}

/** How long a file has to be on screen before the keyboard can approve it. */
const SEEN_MS = 1000

type Pane = "files" | "diff" | "brief"
type Tab = "brief" | "comments"
const PANES: [Pane, string][] = [["files", "Files"], ["diff", "Diff"], ["brief", "Brief and comments"]]

/** How many comments the tab holds, the author's included. Amber when the author flagged this file. */
function CommentCount({ count, flagged }: { count: number; flagged: boolean }) {
  if (count === 0) return null
  return (
    <span className="app-count" data-flagged={flagged || undefined} title={flagged ? "The author flagged this file" : undefined}>
      {count}
      {flagged && <span className="mfc-sr">, flagged by the author</span>}
    </span>
  )
}

export function ReviewWindow({ settings, onOpenSettings, onSetup, onChooseModel, onVoice, covered, reconnecting, updates }: ReviewWindowProps) {
  const core = useCore()
  const [state, dispatch] = useReducer(reviewReducer, initialReviewState)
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
  const [foundRow, setFoundRow] = useState<{ key: string; step: BriefStep } | null>(null)
  /** Which pane shows when the window is too narrow for all three (app.css). */
  const [pane, setPane] = useState<Pane>("diff")
  // At once: what is focused next may be in a pane that is hidden until then.
  const showPane = (next: Pane) => flushSync(() => setPane(next))
  const chatBusy = useChatBusy()
  const leftPane = useRef<LeftPaneHandle>(null)
  const [startError, setStartError] = useState<{ prId: string; message: string } | null>(null)
  const model = settings?.reviewerModel ?? null

  // ------------------------------------------------------------------ PR

  const prsQuery = useQuery("prs.list", {})
  const prs = prsQuery.data?.prs
  useEvent("prs.changed", () => void prsQuery.refetch())
  useEvent("capture.received", () => void prsQuery.refetch())
  const prId = state.prId ?? prs?.[0]?.id ?? null

  const viewQuery = useQuery("prs.get", { prId: prId ?? "" }, { enabled: Boolean(prId) })
  const view: PRView | undefined = viewQuery.data?.pr.id === prId ? viewQuery.data : undefined
  const briefsQuery = useQuery("briefs.get", { prId: prId ?? "" }, { enabled: Boolean(prId) })
  const briefs = briefsQuery.data
  useEvent("pr.updated", (e) => {
    if (e.prId !== prId) return
    void viewQuery.refetch()
    void briefsQuery.refetch()
  })
  useEvent("brief.updated", (e) => e.prId === prId && e.brief.chunkIndex === undefined && void briefsQuery.refetch())
  useEvent("briefs.progress", (e) => e.prId === prId && void briefsQuery.refetch())

  // ------------------------------------------------------------------ file and chunk

  const files = view?.files ?? []
  const order = briefs?.order.length ? briefs.order : (view?.order ?? [])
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

  // ------------------------------------------------------------------ briefs

  const fileBrief: Brief | null = (path && briefs?.briefs.find((b) => b.path === path && b.chunkIndex === undefined)) || null
  const chunkQuery = useQuery("briefs.chunk", { prId: prId ?? "", path: path ?? "", chunkIndex: chunkIndex ?? 0 }, { enabled: Boolean(prId && path && chunkIndex !== undefined) })
  const brief = chunkIndex === undefined ? fileBrief : (chunkQuery.data?.brief ?? null)
  // A chunk brief belongs to one diff: ask again when the file changes under it.
  const briefedDiff = useRef({ key, diffHash: file?.diffHash })
  useEffect(() => {
    const before = briefedDiff.current
    briefedDiff.current = { key, diffHash: file?.diffHash }
    if (chunkIndex !== undefined && before.key === key && before.diffHash !== file?.diffHash) void chunkQuery.refetch()
  }, [key, file?.diffHash])

  const startBriefs = useCallback(
    async (id: string, force: boolean) => {
      setStartError(null)
      try {
        await core.call("briefs.start", { prId: id, ...(force ? { force } : {}) })
        void briefsQuery.refetch()
      } catch (err) {
        setStartError({ prId: id, message: err instanceof Error ? err.message : String(err) })
      }
    },
    [core, briefsQuery],
  )
  // Opening a PR briefs what is missing or out of date. The core reuses the rest.
  const started = useRef(new Set<string>())
  const headSha = view?.details?.headSha
  useEffect(() => {
    if (!prId || !headSha || !model || !settings?.prereview.auto || view?.stale) return
    const once = `${prId}\u0000${headSha}`
    if (started.current.has(once)) return
    started.current.add(once)
    void startBriefs(prId, false)
  }, [prId, headSha, model, settings?.prereview.auto, view?.stale, startBriefs])

  // What is really on screen, for autopilot. Not ready while the diff is loading, failed or missing.
  // (Spread, so that these pass whether or not the pane declares them yet.)
  const seen = {
    shown: path ? { path, chunkIndex, diffHash: diffHash ?? "", ready: diffHash !== undefined } : null,
    chunkBriefError: chunkIndex !== undefined ? (chunkQuery.error?.message ?? null) : null,
  }

  // ------------------------------------------------------------------ verdicts by voice

  const note = useRef<TextFieldHandle>(null)
  const spoken = useSpokenReview({
    path, own: Boolean(view?.viewer?.isAuthor),
    where: `${key}\u0000${diffHash ?? ""}`,
    noteOpen: composerOpen,
    submitOpen,
    note,
    onShow: showPane,
    onCloseSubmit: () => setSubmitOpen(false),
  })

  // ------------------------------------------------------------------ autopilot

  // DiffPane keeps its own chunk progress; reload it after autopilot marks one and moves on.
  const clickedChunk = useRef(false)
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
    briefPending: chunkIndex !== undefined && chunkQuery.loading,
    chunks: shown?.chunks,
    config: settings?.autopilot,
    pausedBy: { chat: chatBusy, changeRequest: composerOpen || Boolean(spoken.asking), submit: submitOpen, modelPicker: pickerOpen || searching || keysOpen || covered || reconnecting },
    ...seen,
    onSelectFile: (p) => prId && dispatch({ type: "selectFile", prId, path: p }),
    onSelectChunk: (p, chunk) => {
      if (!prId) return
      dispatch({ type: "setChunk", prId, path: p, chunk })
      clickedChunk.current = false
      dispatch({ type: "reloadDiff" })
    },
  })
  const playing = autopilot.state.status === "playing" || autopilot.state.status === "waiting"

  // Typing anywhere stops autopilot until the person starts it again: the file must not move under them.
  const apRef = useRef(autopilot)
  apRef.current = autopilot
  useEffect(() => {
    const onType = (e: Event) => {
      if (!isTextEntry(e.target) || !apRef.current.state.running) return
      apRef.current.pause(e.target.closest(".mfc-composer") ? "chat" : "manual")
    }
    const events = ["focusin", "keydown", "input", "compositionstart"] as const
    for (const name of events) document.addEventListener(name, onType, true)
    return () => events.forEach((name) => document.removeEventListener(name, onType, true))
  }, [])

  const toggleAutopilot = () => {
    if (!autopilot.state.running) {
      if (isTextEntry(document.activeElement)) document.activeElement.blur()
      // On a file autopilot does not walk: go back to where it was.
      const at = autopilot.state.currentPath
      if (at && at !== path) autopilot.selectFile(at)
    }
    autopilot.toggle()
  }

  // ------------------------------------------------------------------ selection

  const selectPr = useCallback((next: string | null) => {
    apRef.current.pause()
    setComposerOpen(false)
    setSubmitOpen(false)
    dispatch({ type: "selectPr", prId: next })
  }, [])
  const selectFile = (next: string) => {
    if (!prId) return
    const target = files.find((f) => f.path === next)
    if (target?.lowTouch || target?.pureRename) autopilot.pause()
    dispatch({ type: "selectFile", prId, path: next })
  }

  const onAutopilotFile = autopilot.state.currentPath === path
  const stepIndex = onAutopilotFile ? autopilot.state.stepIndex : Math.min(state.steps[key] ?? 0, Math.max(0, (brief?.steps.length ?? 1) - 1))
  const found = foundRow?.key === `${key}\u0000${chunkIndex ?? ""}` ? foundRow.step : null
  const activeStep: BriefStep | null = found ?? brief?.steps[stepIndex] ?? null
  const selectStep = (index: number) => {
    setFoundRow(null)
    if (onAutopilotFile) autopilot.selectStep(index)
    else if (prId && path) dispatch({ type: "setStep", prId, path, step: index })
  }

  // ------------------------------------------------------------------ the diff pane's own view of the core

  const epoch = state.epoch
  const diffKey = `${key}\u0000${epoch}`
  const diffClient = useMemo(
    () =>
      watchDiff(
        core,
        { prId: prId ?? "", path: path ?? "" },
        (d) => {
          const diff: ShownDiff = { epoch, prId: prId ?? "", path: path ?? "", hash: d.diffHash, chunks: d.chunks }
          dispatch({ type: "diffShown", diff })
        },
        () => dispatch({ type: "diffFailed", epoch }),
      ),
    [core, prId, path, epoch],
  )
  // The diff pane's client has no supervisor of its own: load its diff again after a restart.
  useEffect(() => onCoreRestarted(core, () => dispatch({ type: "reloadDiff" })), [core])

  // ------------------------------------------------------------------ verdicts, commands

  const pathRef = useRef(path)
  pathRef.current = path
  const focusDiff = useRef(false)
  const advanceFrom = (from: string) => {
    void viewQuery.refetch()
    // Only if the person has not gone elsewhere meanwhile, and is not typing there.
    // The change note that was just saved still has focus at this point; it does not count.
    const typing = isTextEntry(document.activeElement) && !document.activeElement.closest(".mf-change-composer")
    if (!prId || pathRef.current !== from || typing) return
    const next = nextUndecided(files, order, from)
    if (!next) return
    focusDiff.current = !document.activeElement || document.activeElement === document.body || Boolean(document.activeElement.closest(".mf-verdicts"))
    dispatch({ type: "selectFile", prId, path: next })
  }
  // Keyboard users continue from the new diff, not from a button that was disabled under them.
  useEffect(() => {
    if (!focusDiff.current || !shown) return
    focusDiff.current = false
    const id = requestAnimationFrame(() => document.querySelector<HTMLElement>(".app-diff .diff-scroll")?.focus())
    return () => cancelAnimationFrame(id)
  }, [shown])

  /** When the diff on screen appeared. */
  const arrivedAt = useRef(0)
  useEffect(() => { arrivedAt.current = Date.now() }, [key, diffHash])

  useCommands({
    blocked: covered || submitOpen || keysOpen,
    searching,
    onSearch: () => setSearching((open) => !open),
    onSettings: () => !submitOpen && !keysOpen && onOpenSettings(),
    onNewPr: () => {
      showPane("files")
      leftPane.current?.openAddPr()
    },
    onFind: () => {
      showPane("files")
      leftPane.current?.focusFilter()
    },
    onApprove: () => {
      // The next file takes this one's place: a second press must not decide on what nobody has seen.
      if (pickerOpen || Date.now() - arrivedAt.current < SEEN_MS || document.querySelector(".mf-modal-backdrop")) return
      if (spoken.asking) spoken.cancel()
      document.querySelector<HTMLButtonElement>("button[data-voice=approve]")?.click()
    },
    onRequestChanges: () => {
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
    goTo({ path: hit.path, chunk: hit.chunkIndex })
    if (hit.kind === "diff" && hit.row !== undefined) {
      // A new title each time, so that the same line is scrolled to again.
      setFoundRow({ key: `${fileKey(prId, hit.path)}\u0000${hit.chunkIndex ?? ""}`, step: { title: `found ${Date.now()}`, note: "", rows: [[hit.row, hit.row]] } })
      showPane("diff")
      return void focusOn(".app-diff .diff-scroll, .app-diff .chunk-stack")
    }
    showPane("brief")
    showTab(hit.kind === "chat" ? "comments" : "brief", fileKey(prId, hit.path))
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
  const press = (selector: string) => () => document.querySelector<HTMLButtonElement>(selector)?.click()
  // Approving is left out on purpose: a list is too easy to run by accident.
  const searchActions: SearchAction[] = [
    { name: "Next file that needs a look", keys: letters ? "J" : undefined, run: () => move({ action: "next_file" }) },
    { name: autopilot.state.running ? "Pause autopilot" : "Start autopilot", keys: letters ? "p" : undefined, run: toggleAutopilot },
    ...(view?.viewer?.isAuthor
      ? [{ name: "Flag this file for colleagues", keys: "⇧⌘M", run: () => (showPane("files"), press("button[data-voice=changes]")()) }, { name: "Upload context…", run: () => (showPane("files"), press("button[data-voice=open-submit]")()) }]
      : [{ name: "Request changes on this file", keys: "⇧⌘M", run: () => (showPane("files"), press("button[data-voice=changes]")()) }, { name: "Submit review…", run: () => (showPane("files"), press("button[data-voice=open-submit]")()) }]),
    { name: "Ask about this file", keys: letters ? "i" : undefined, run: () => (showPane("brief"), focusOn(".app-chat .mfc-input")) },
  ].filter(() => Boolean(prId && path))
  searchActions.push(
    { name: "Add a pull request", keys: "⌘N", run: () => (showPane("files"), leftPane.current?.openAddPr()) },
    { name: "Choose the reviewer model", run: () => onOpenSettings("models") },
    { name: "Keyboard shortcuts", keys: letters ? "?" : undefined, run: () => setKeysOpen(true) },
  )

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

  const askWhy = ({ path: asked }: AskWhyContext) => {
    autopilot.pause("chat")
    showPane("brief")
    const field = document.querySelector<HTMLTextAreaElement>(".app-chat .mfc-input")
    if (!field) return
    field.focus()
    // Typed, not sent: the person decides whether to spend the tokens.
    if (!field.value) document.execCommand?.("insertText", false, `Why did the agent change ${asked}?`)
  }

  // ------------------------------------------------------------------ moving by chat

  const [notice, setNotice] = useState<{ key: string; text: string; action?: { label: string; run(): void } } | null>(null)
  const [cameFrom, setCameFrom] = useState<(Place & { prId: string }) | null>(null)
  const placeKey = (p: string, chunk?: number) => `${prId}\u0000${p}\u0000${chunk ?? ""}`
  const here = placeKey(path ?? "", chunkIndex)

  const goTo = (to: Place) => {
    if (!prId || !path) return
    if (to.path !== path) selectFile(to.path)
    const large = files.find((f) => f.path === to.path)?.large
    if (large && to.chunk !== undefined) {
      const chunk = to.chunk
      dispatch({ type: "setChunk", prId, path: to.path, chunk })
      // The diff pane holds its own place once clicked in; start it again from ours.
      if (clickedChunk.current && to.path === path) dispatch({ type: "reloadDiff" })
      clickedChunk.current = false
      void core.call("files.focus", { prId, path: to.path, chunkIndex: chunk }).catch(() => {})
    }
    setCameFrom({ prId, path, chunk: chunkIndex })
  }

  /** Does what was asked in the chat, and says so there. */
  const move = (m: ReviewMove) => {
    const say = (text: string) => setNotice({ key: here, text })
    if (!prId || !path) return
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
      if (next < 0 || next >= count) return say(!count ? "This brief has no steps yet." : next < 0 ? "This is the first step." : "This is the last step.")
      selectStep(next)
      return say(`Step ${next + 1} of ${count}.`)
    }
    const to = destination(m, { files, order, path, chunk: chunkIndex, chunkCount: shown?.chunks.length ?? file?.progress?.total ?? 0, previous: cameFrom?.prId === prId ? cameFrom : null })
    if (typeof to === "string") return say(to)
    goTo(to)
    const target = files.find((f) => f.path === to.path)
    const chunk = target?.large ? (to.chunk ?? state.chunks[fileKey(prId, to.path)] ?? target.progress?.current ?? 0) : undefined
    const undecided = to.path !== path && file && !file.lowTouch && !file.pureRename && (!file.verdict || file.verdictStale)
    setNotice({
      key: placeKey(to.path, chunk),
      text: to.path === path ? (chunk === undefined ? "This file is already open." : `Chunk ${chunk + 1}.`) : undecided ? `Left ${path} undecided.` : `Moved here from ${path}.`,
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

  useEvent("review.move", (e) => {
    // Only from the place it was asked in: the person may have gone elsewhere while waiting.
    if (e.prId !== prId || e.path !== path || e.chunkIndex !== chunkIndex) return
    const active = document.activeElement
    const typing = Boolean(document.querySelector<HTMLTextAreaElement>(".app-chat .mfc-input")?.value.trim()) || (isTextEntry(active) && !active.closest(".mfc-composer"))
    if (!typing && !composerOpen && !submitOpen && !covered && !pickerOpen && !searching && !keysOpen && !spoken.asking) return move(e.move)
    setNotice({ key: here, text: "Ready to move when you are done here.", action: { label: "Go now", run: () => latestMove.current(e.move) } })
  })
  const onCommand = (text: string) => {
    const m = parseCommand(text, files)
    if (m) move(m)
    else setNotice(null)
    return m !== null
  }

  // ------------------------------------------------------------------ keys without ⌘

  const diffMover = useRef<DiffMover>(null)
  const DIFF_LINES = ".app-diff .chunk-card.current .diff-scroll, .app-diff .diff-scroll, .app-diff .chunk-stack"
  const leaveField = () => {
    if (isTextEntry(document.activeElement)) document.activeElement.blur()
    document.querySelector<HTMLElement>(DIFF_LINES)?.focus({ preventScroll: true })
  }
  useLetterKeys({
    on: letters && !covered && !submitOpen && !searching && !pickerOpen && !keysOpen && !spoken.asking,
    onLeaveField: leaveField,
    onAction: (action) => {
      if (action.do === "help") return setKeysOpen(true)
      if (action.do === "search") return setSearching(true)
      if (!prId || !path) return
      if (action.do === "autopilot") return toggleAutopilot()
      if (action.do === "brief" || action.do === "comments") {
        showPane("brief")
        return showTab(action.do)
      }
      if (action.do === "ask") {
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
      move(action.move)
    },
  })

  // ------------------------------------------------------------------ voice

  const [voiceSource] = useState(createVoiceSource)
  const chatPane = useRef<ChatHandle>(null)
  const names = useMemo(() => spokenNames(files), [files])
  const mayListen = Boolean(prId && path) && !covered && !pickerOpen && !searching && !keysOpen && (spoken.mode !== null || (!submitOpen && !composerOpen))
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
      const done = spoken.hear(text)
      // Text put into a field takes the focus there, where the next V would be typed.
      if (byKey && isTextEntry(document.activeElement)) leaveField()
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
  useEffect(() => {
    if (voice.talking !== "no" || !sendWhenHeard.current) return
    sendWhenHeard.current = false
    sendSaid()
  }, [voice.talking])
  // A note that was opened by holding V takes the focus just after it appears.
  useEffect(() => {
    if (spoken.mode !== "note" || !heardByKey.current) return
    const timer = setTimeout(leaveField)
    return () => clearTimeout(timer)
  }, [spoken.mode])

  const empty = prs !== undefined && prs.length === 0 && !prId
  const startMessage = startError && startError.prId === prId ? startError.message : null

  const flagged = Boolean(view?.remoteContext?.flags?.some((f) => f.path === path))
  const fromAuthor = (flagged ? 1 : 0) + (view?.remoteContext?.note ? 1 : 0)
  const briefTab = prId && path && (
    <div className="app-brief" key={key}>
      {settings && !model && (
        <NoticeBanner variant="info" title="No reviewer model" action={<Button size="sm" onClick={() => onSetup(2)}>Choose a model</Button>}>
          Briefs and chat need one.
        </NoticeBanner>
      )}
      <BriefPane
        brief={brief}
        briefsStatus={briefs?.status ?? "idle"}
        progress={briefs ? { done: briefs.done, total: briefs.total } : undefined}
        briefsError={startMessage ?? briefsQuery.error?.message ?? briefs?.error ?? null}
        chunkIndex={chunkIndex}
        chunkLoading={chunkIndex !== undefined && chunkQuery.loading}
        chunkError={chunkIndex !== undefined ? (chunkQuery.error?.message ?? null) : null}
        remoteContext={view?.remoteContext}
        withoutContext={Boolean(view && view.sessions.length === 0 && !view.remoteContext)}
        activeStepIndex={stepIndex}
        onSelectStep={selectStep}
        onRebrief={() => (model ? void startBriefs(prId, true) : onSetup(2))}
        // Neither retrying nor generating forces: only the confirmed "Re-brief all" pays again.
        onRetry={chunkIndex !== undefined ? () => void chunkQuery.refetch() : () => void startBriefs(prId, false)}
        {...{
          loading: briefsQuery.loading && !briefs,
          onGenerate: () => (!model ? onSetup(2) : chunkIndex !== undefined ? void chunkQuery.refetch() : void startBriefs(prId, false)),
        }}
        onOpenExternalUrl={openExternal}
      />
    </div>
  )

  return (
    <div className="window app-window" inert={covered}>
      <Titlebar
        view={view}
        reconnecting={reconnecting}
        onOpenSettings={() => onOpenSettings()}
        updates={updates}
        onSearch={() => setSearching(true)}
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
      <nav className="app-panes" aria-label="Panes">
        {PANES.map(([id, label]) => (
          <button key={id} type="button" data-pane={id} aria-pressed={pane === id} onClick={() => setPane(id)}>
            {label}
          </button>
        ))}
      </nav>
      <div className="review" data-pane={pane}>
        <LeftPane
          ref={leftPane}
          shortcuts={false}
          selectedPrId={prId}
          onSelectPr={selectPr}
          selectedFilePath={path}
          // The pane reports its own default before ours is loaded; ours wins.
          onSelectFile={(p) => {
            if (!view) return
            selectFile(p)
            setPane("diff")
          }}
          autopilotPath={autopilot.state.running ? autopilot.state.currentPath : (view?.pr.autopilotPath ?? null)}
          onOpenSettings={onOpenSettings}
          footer={
            prId && view && file ? (
              <VerdictBar
                key={prId}
                prId={prId}
                file={file}
                files={view.files}
                diffHash={diffHash}
                nextPath={nextUndecided(view.files, order, file.path)}
                isSelfReview={Boolean(view.viewer?.isAuthor)}
                draftStore={drafts}
                noteRef={note}
                onVerdictChanged={(verdict) => (verdict ? advanceFrom(file.path) : void viewQuery.refetch())}
                onOpenSubmit={() => {
                  submitted.current = { shownHeadSha: headSha, shownFiles: view.files }
                  setSubmitOpen(true)
                }}
                onRequestChangesOpenChange={setComposerOpen}
              />
            ) : null
          }
        />

        {empty ? (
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
          <div className="app-diff" key={diffKey}>
            <CoreProvider client={diffClient}>
              <DiffPane
                prId={path ? prId : null}
                file={file}
                brief={fileBrief}
                activeStep={activeStep}
                activeChunkIndex={chunkIndex}
                onChunkChange={(chunk) => {
                  if (!prId || !path) return
                  clickedChunk.current = true
                  dispatch({ type: "setChunk", prId, path, chunk })
                }}
                onAskWhy={askWhy}
                prUrl={view?.pr.url}
                headSha={headSha}
                onOpenExternalUrl={openExternal}
                mover={diffMover}
              />
            </CoreProvider>
          </div>
        )}

        {file && !empty && (
          <div className="app-autopilot">
            <AutopilotBar state={autopilot.state} onToggle={toggleAutopilot} onPrev={autopilot.prevStep} onNext={autopilot.nextStep} onRestart={autopilot.restartFile} />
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
                  model={model ?? undefined}
                  onOpenFile={(p) => files.some((f) => f.path === p) && selectFile(p)}
                  onOpenLink={openExternal}
                  onSend={() => {
                    autopilot.pause("chat")
                    showTab("comments")
                  }}
                  onCommand={onCommand}
                  handle={chatPane}
                  tools={<VoiceButtons voice={voice} holdKey={letters} />}
                  caption={<VoiceCaption voice={voice} />}
                  notice={notice?.key === here ? notice : null}
                  before={<AuthorComments context={view?.remoteContext} path={path} />}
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
                          badge: <CommentCount count={count + fromAuthor} flagged={flagged} />,
                          content: messages,
                        },
                      ]}
                    />
                  )}
                  hint={playing ? "Sending pauses autopilot" : undefined}
                />
              </div>
            </>
          ) : null}
        </aside>
      </div>

      {prId && (
        <SubmitDialog
          key={prId}
          open={submitOpen}
          prId={prId}
          draftStore={drafts}
          onClose={() => setSubmitOpen(false)}
          onReviewPublished={() => void viewQuery.refetch()}
          onContextPublished={() => void viewQuery.refetch()}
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
          onOpenSettings={onOpenSettings}
          onOpenHit={openHit}
        />
      )}
      <Shortcuts open={keysOpen} letters={letters} own={Boolean(view?.viewer?.isAuthor)} onClose={() => setKeysOpen(false)} />
      <SpokenPrompt spoken={spoken} caption={voice.caption} />
      <Toasts />
    </div>
  )
}
