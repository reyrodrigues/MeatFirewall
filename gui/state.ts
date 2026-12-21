// MeatFirewall GUI controller: state, RPC calls, and actions.
// Contract types (View, UiNode, DiffDocument, ...) are ambient globals.
import { buildItems, parseDiff, type ChunkProgress, type ChunkStatus, type DiffChunk, type DiffRow, type DisplayItem } from "./diff.ts"

export type { ChunkProgress, ChunkStatus, DiffChunk, DisplayItem }

export interface PRSummary {
  id: string
  url: string
  owner: string
  repo: string
  number: number
  title?: string
  agent: string
  sessionCount: number
  createdAt: number
}

export interface PRFile {
  path: string
  previousPath?: string
  status: string
  additions: number
  deletions: number
  hasPatch?: boolean
  /** Captured sessions that edited this file; 0 means the change is unexplained by history. */
  sessionCount?: number
  /** More than 1000 changed lines: reviewed chunk by chunk. */
  large?: boolean
  reviewedChunks?: number
  totalChunks?: number
}


export interface FileTouch {
  op: string
  tool: string
  timestamp?: number | null
  subagent?: string | null
  prompt?: string | null
  rationale?: string | null
  change?: string | null
  command?: string | null
}

/** One authoring session that edited the focused file. */
export interface FileSession {
  agent: string
  sessionId: string
  transcriptPath?: string | null
  edits: number
  shellMentions: number
  firstAt?: number | null
  lastAt?: number | null
  touches: FileTouch[]
}

/** A model the reviewer can run on. */
export interface ModelOption {
  providerID: string
  id: string
  name: string
  variants: string[]
  defaultVariant?: string | null
  released: number
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

/** The pre-reviewer's brief for one file. */
export interface Brief {
  path: string
  lowTouch: boolean
  lowTouchReason?: string
  severity: number
  title: string
  what: string
  why: string
  intent: "matches" | "partial" | "diverges" | "unexplained"
  concerns: string[]
  steps: { index: number; note: string }[]
  stepCount: number
  sessions: string[]
  error?: string
}

export interface PreReviewInfo {
  status: string
  running: boolean
  done: number
  total: number
  model?: string | null
  error?: string | null
}

/** Autopilot: walks the files in review order, each diff step on a timer. */
export interface Autopilot {
  playing: boolean
  /** File under the pointer. */
  path: string | null
  /** Seconds spent on this file. */
  elapsed: number
  /** Seconds this file gets. */
  duration: number
  step: number
  /** Cumulative end time (s) of each diff step. */
  stepEnds: number[]
  /** Diff line of each step's @@ row (normal files). */
  stepLines: number[]
  reviewed: string[]
  /** Holding: the diff or brief is still loading. */
  waiting: boolean
}

export interface ChatMessage {
  id: string
  role: "user" | "assistant"
  text: string
  pending?: boolean
  /** The file whose brief the exchange is about. */
  path?: string | null
}

export interface FileVerdict {
  verdict: "approved" | "changes"
  note?: string
  at: number
}

export interface ReviewState {
  prs: PRSummary[]
  prId: string | null
  pr: any | null
  details: any | null
  files: PRFile[]
  focusedPath: string | null
  diffRows: DiffRow[]
  diffAvailable: boolean
  /** Large file under chunked review. */
  large: boolean
  chunks: DiffChunk[]
  progress: ChunkProgress | null
  /** Rows + chunk headers as rendered; rebuilt when chunks or progress change. */
  items: DisplayItem[]
  /** Item index of the current chunk header, for scrolling it into view. */
  scrollTo: number | undefined
  fileSessions: FileSession[]
  loadingFileSessions: boolean
  chat: ChatMessage[]
  chatPending: boolean
  loadingPRs: boolean
  loadingPR: boolean
  sending: boolean
  error: string | null
  showAddInput: boolean
  /** The "Moved without changes" group is expanded. */
  showMoved: boolean
  addingPR: boolean
  status: { home: string; intakePort: number; listening: boolean; prCount: number } | null
  models: ModelOption[]
  /** The reviewer model picked in the composer (persisted); null uses the session's / default model. */
  reviewerModel: ModelRef | null
  /** Model the review session last ran on, from the server. */
  sessionModel: ModelRef | null
  defaultModel: ModelRef | null
  briefs: Record<string, Brief>
  /** Review order: least severe first, low-touch last. */
  order: string[]
  prereview: PreReviewInfo | null
  rightTab: "brief" | "chat"
  ap: Autopilot
  /** The diff for the focused file is loading. */
  loadingDiff: boolean
  /** No reviewer model chosen yet: the window opens on the model picker. */
  needsModel: boolean
  /** The model highlighted in the picker. */
  setupModel: ModelRef | null
  /** The picker was opened from the composer (not first run): it can be dismissed. */
  pickerCancelable: boolean
  verdicts: Record<string, FileVerdict>
  /** The next composer submit is the change request for the focused file. */
  requestingChanges: boolean
  /** Showing the review preview before publishing it to GitHub. */
  confirmSubmit: boolean
  submitting: boolean
  submittedReview: { event: string; at: number } | null
  /** Signed-in GitHub user; isAuthor means this is a self-review. */
  viewer: { login: string; isAuthor: boolean } | null
  /** Context downloaded from the author's MeatFirewall comment (third-party reviews). */
  remoteContext: RemoteContextInfo | null
  /** The context comment this user published (self-reviews). */
  contextComment: { id: number; url: string; at: number; resolved: boolean } | null
}

export interface RemoteContextInfo {
  url: string
  author: string
  updatedAt: string
  files: number
  sessions: number
}

/** APPROVE / REQUEST_CHANGES go to GitHub as a review; CONTEXT is the self-review context comment. */
export type PlanEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT" | "CONTEXT"

export interface Controller {
  state: ReviewState
  changed: ScriptSignal<any[]>
  /** Fires on autopilot clock ticks only (the countdown), so the rest of the window doesn't redraw. */
  ticked: ScriptSignal<any[]>
  editor: Editor
  addUrlEditor: Editor
  modelFilter: Editor
  loadPRs: () => void
  selectPR: (prId: string) => void
  focusFile: (path: string) => void
  refreshChat: () => void
  sendChat: (text: string) => void
  askWhy: () => void
  focusChunk: (index: number) => void
  nextChunk: () => void
  prevChunk: () => void
  refreshPR: () => void
  toggleAddInput: () => void
  toggleMoved: () => void
  submitAddPR: () => void
  removePR: (prId: string) => void
  loadStatus: () => void
  loadModels: () => void
  /** The model the next message will use. */
  activeModel: () => ModelRef | null
  modelLabel: (m: ModelRef | null) => { name: string; variant: string }
  /** Open the model picker over the review (cancelable). */
  openModelPicker: () => void
  cancelModelPicker: () => void
  stopChat: () => void
  isLowTouch: (f: PRFile) => boolean
  reviewOrder: () => string[]
  refreshPreReview: (prId?: string) => void
  runPreReview: (force?: boolean) => void
  togglePlay: () => void
  skipFile: () => void
  prevFile: () => void
  restartFile: () => void
  jumpStep: (index: number) => void
  setRightTab: (tab: "brief" | "chat") => void
  /** Models matching the picker's filter: default and recent first. */
  setupModels: () => ModelOption[]
  approveFile: () => void
  requestChanges: () => void
  clearVerdict: () => void
  cancelRequest: () => void
  /** Files that need a verdict (low-touch files don't). */
  verdictFiles: () => PRFile[]
  reviewPlan: () => { event: PlanEvent; body: string; decided: number; total: number; summary: string; self: boolean }
  askSubmit: () => void
  cancelSubmit: () => void
  submitReview: () => void
  providerName: (providerID: string) => string
  chooseSetupModel: (m: ModelRef) => void
  confirmModel: () => void
}

export function createController(ctx: WindowContext): Controller {
  const Server = ctx.GetService("Server")
  const Store = ctx.GetService("Store")
  const Toast = ctx.GetService("Toast")
  const Models = ctx.GetService("Models")

  const saved = Store.Value<{ prId: string | null }>("ui-state", { prId: null })
  const savedModel = Store.Value<{ model: ModelRef | null; recent: ModelRef[] }>("reviewer-model", { model: null, recent: [] })

  const state: ReviewState = {
    prs: [],
    prId: null,
    pr: null,
    details: null,
    files: [],
    focusedPath: null,
    diffRows: [],
    diffAvailable: false,
    large: false,
    chunks: [],
    progress: null,
    items: [],
    scrollTo: undefined,
    fileSessions: [],
    loadingFileSessions: false,
    chat: [],
    chatPending: false,
    loadingPRs: false,
    loadingPR: false,
    sending: false,
    error: null,
    showAddInput: false,
    showMoved: false,
    addingPR: false,
    status: null,
    models: [],
    reviewerModel: savedModel.Get().model ?? null,
    sessionModel: null,
    defaultModel: null,
    briefs: {},
    order: [],
    prereview: null,
    rightTab: "brief",
    ap: { playing: false, path: null, elapsed: 0, duration: 30, step: 0, stepEnds: [], stepLines: [], reviewed: [], waiting: false },
    loadingDiff: false,
    needsModel: !savedModel.Get().model,
    setupModel: null,
    pickerCancelable: false,
    verdicts: {},
    requestingChanges: false,
    confirmSubmit: false,
    submitting: false,
    submittedReview: null,
    viewer: null,
    remoteContext: null,
    contextComment: null,
  }
  const changed = ctx.CreateSignal()
  const ticked = ctx.CreateSignal()
  // Pass the initial text explicitly, as every built-in plugin with several editors does: argument-less
  // CreateEditor() calls appear to hand back one shared field (typing anywhere landed in the add-URL box).
  const editor = ctx.CreateEditor("")
  const addUrlEditor = ctx.CreateEditor("")
  const modelFilter = ctx.CreateEditor("")
  // Typing redraws the window through its own signal, as OpenCode's built-in pages do. It must not bump
  // `changed`: every pane memo is versioned on that, so each keystroke would rebuild the whole review
  // (diff included) under the field. Memos that show typed text carry the editor's Version() instead.
  const typed = ctx.CreateSignal()
  modelFilter.Changed.Connect(() => typed.Fire())
  editor.Changed.Connect(() => typed.Fire())
  addUrlEditor.Changed.Connect(() => typed.Fire())
  const focusOnly = (target: Editor) => target.Focus()

  async function rpc(method: string, input: Record<string, unknown>): Promise<any> {
    const res = await Server.RpcAsync("meatfirewall", method, input)
    if (!res.ok) {
      const body = res.json as any
      throw new Error(res.error ?? body?.message ?? body?.error?.message ?? `RPC ${method} failed`)
    }
    // The RPC HTTP body wraps the method result in {output: ...}; tolerate both shapes.
    const body = res.json as any
    return body && typeof body === "object" && "output" in body ? body.output : body
  }

  function persist(): void {
    saved.Set({ prId: state.prId })
  }

  function fail(message: string): void {
    state.error = message
    changed.Fire()
  }

  function loadPRs(): void {
    task.spawn(async () => {
      state.loadingPRs = true
      changed.Fire()
      try {
        const res = await rpc("listPRs", {})
        state.prs = (res?.prs ?? []) as PRSummary[]
        state.error = null
        const wanted = state.prId ?? saved.Get().prId
        if (wanted && state.prs.some((p) => p.id === wanted)) {
          if (state.prId !== wanted) await selectPRInner(wanted)
        } else if (!state.prId && state.prs.length > 0) {
          await selectPRInner(state.prs[0].id)
        } else if (state.prId && !state.prs.some((p) => p.id === state.prId)) {
          state.prId = null
          state.pr = null
          state.files = []
          state.diffRows = []
          state.chat = []
          persist()
        }
      } catch (err: any) {
        fail(err?.message ?? "Could not reach the MeatFirewall server plugin")
      }
      state.loadingPRs = false
      changed.Fire()
    })
  }

  async function selectPRInner(prId: string): Promise<void> {
    state.prId = prId
    state.loadingPR = true
    state.files = []
    state.focusedPath = null
    state.diffRows = []
    state.diffAvailable = false
    clearChunks()
    state.fileSessions = []
    state.chat = []
    state.chatPending = false
    state.error = null
    state.briefs = {}
    state.order = []
    state.prereview = null
    state.verdicts = {}
    state.requestingChanges = false
    state.confirmSubmit = false
    state.submittedReview = null
    state.viewer = null
    state.remoteContext = null
    state.contextComment = null
    const restored = apStore(prId).Get()
    state.ap = { playing: false, path: null, elapsed: 0, duration: 30, step: 0, stepEnds: [], stepLines: [], reviewed: restored.reviewed ?? [], waiting: false }
    persist()
    changed.Fire()
    try {
      const res = await rpc("getPR", { prId })
      if (state.prId !== prId) return
      state.pr = res.pr
      state.verdicts = (res.pr?.verdicts ?? {}) as Record<string, FileVerdict>
      state.submittedReview = res.pr?.submittedReview ?? null
      state.viewer = res.pr?.viewer ?? null
      state.remoteContext = res.pr?.remoteContext ?? null
      state.contextComment = res.pr?.contextComment ?? null
      state.details = res.details ?? null
      state.files = (res.files ?? []) as PRFile[]
      if (res.error) state.error = res.error
      state.loadingPR = false
      changed.Fire()
      // Opening a PR is what starts its pre-review (unchanged files keep their briefs).
      if (state.reviewerModel) await startBriefing(prId)
      await refreshPreReviewInner(prId)
      // Resume where the autopilot stopped, else the first unreviewed file in review order.
      const order = reviewOrder()
      const first =
        (restored.path && order.includes(restored.path) ? restored.path : undefined) ??
        walkable(order).find((p) => !state.ap.reviewed.includes(p)) ??
        walkable(order)[0] ??
        order[0]
      if (first) await focusFileInner(first)
      await refreshChatInner()
    } catch (err: any) {
      state.loadingPR = false
      fail(err?.message ?? "Could not load PR")
    }
  }

  function selectPR(prId: string): void {
    task.spawn(() => selectPRInner(prId))
  }

  async function focusFileInner(path: string): Promise<void> {
    const prId = state.prId
    if (!prId) return
    state.focusedPath = path
    state.fileSessions = []
    state.loadingFileSessions = true
    // The autopilot pointer follows whatever file is focused, starting it over.
    state.requestingChanges = false
    state.ap.path = path
    state.ap.elapsed = 0
    state.ap.step = 0
    state.ap.stepEnds = []
    state.ap.stepLines = []
    state.loadingDiff = true
    if (state.ap.playing) state.rightTab = "brief"
    if (state.prId) apStore(state.prId).Set({ path, reviewed: state.ap.reviewed })
    changed.Fire()
    // Which sessions edited this file (independent of the diff fetch).
    void rpc("getFileSessions", { prId, path })
      .then((res) => {
        if (state.prId !== prId || state.focusedPath !== path) return
        state.fileSessions = (res?.sessions ?? []) as FileSession[]
      })
      .catch(() => {})
      .finally(() => {
        if (state.focusedPath !== path) return
        state.loadingFileSessions = false
        changed.Fire()
      })
    try {
      const res = await rpc("getFileDiff", { prId, path })
      if (state.prId !== prId || state.focusedPath !== path) return
      state.diffAvailable = Boolean(res?.available)
      state.diffRows = res?.available && res.diff ? parseDiff(res.diff) : []
      state.large = Boolean(res?.large)
      state.chunks = (res?.chunks ?? []) as DiffChunk[]
      state.progress = (res?.progress ?? null) as ChunkProgress | null
      rebuildItems(true)
      planSteps()
      state.loadingDiff = false
      changed.Fire()
      // Seed the reviewer's context with the focused diff, or the current chunk of a large file (fire and forget).
      void rpc("focusFile", { prId, path }).catch(() => {})
    } catch {
      state.diffRows = []
      state.diffAvailable = false
      clearChunks()
      rebuildItems(false)
      planSteps()
      state.loadingDiff = false
      changed.Fire()
    }
  }

  function clearChunks(): void {
    state.large = false
    state.chunks = []
    state.progress = null
    state.items = []
    state.scrollTo = undefined
  }

  function rebuildItems(scroll: boolean): void {
    const { items, currentAt } = buildItems(state.diffRows, state.large ? state.chunks : [], state.progress)
    state.items = items
    if (scroll) state.scrollTo = state.large ? currentAt : 0
  }

  function syncFileProgress(path: string, progress: ChunkProgress): void {
    state.files = state.files.map((f) =>
      f.path === path ? { ...f, reviewedChunks: progress.reviewed.length, totalChunks: progress.total } : f,
    )
  }

  /** Move a large-file review to chunk `index`; `markReviewed` closes out another chunk. */
  function focusChunkInner(index: number, markReviewed?: number): void {
    const prId = state.prId
    const path = state.focusedPath
    const p = state.progress
    if (!prId || !path || !p || index < 0 || index >= state.chunks.length) return
    // Optimistic: update locally, then persist and re-seed the reviewer.
    const reviewed = markReviewed !== undefined && !p.reviewed.includes(markReviewed) ? [...p.reviewed, markReviewed].sort((a, b) => a - b) : p.reviewed
    state.progress = { ...p, current: index, reviewed }
    syncFileProgress(path, state.progress)
    rebuildItems(true)
    changed.Fire()
    task.spawn(async () => {
      try {
        const res = await rpc("focusChunk", markReviewed !== undefined ? { prId, path, index, markReviewed } : { prId, path, index })
        if (state.prId !== prId || state.focusedPath !== path || !res?.progress) return
        state.progress = res.progress as ChunkProgress
        syncFileProgress(path, state.progress)
        rebuildItems(false)
        changed.Fire()
      } catch (err: any) {
        Toast.Error("Could not move the review", err?.message ?? "")
      }
    })
  }

  function focusChunk(index: number): void {
    focusChunkInner(index)
  }

  /** Mark the current chunk reviewed and move to the next pending one (after it, then wrapping). */
  function nextChunk(): void {
    const p = state.progress
    if (!p) return
    const n = state.chunks.length
    const done = new Set([...p.reviewed, p.current])
    let next = -1
    for (let k = 1; k <= n; k++) {
      const i = (p.current + k) % n
      if (!done.has(i)) {
        next = i
        break
      }
    }
    if (next === -1) {
      // Everything reviewed: record the last one and stay put.
      focusChunkInner(p.current, p.current)
      Toast.Show({ title: "File reviewed", description: `All ${n} chunks of ${state.focusedPath} are reviewed.` })
      return
    }
    focusChunkInner(next, p.current)
  }

  function prevChunk(): void {
    const p = state.progress
    if (p && p.current > 0) focusChunkInner(p.current - 1)
  }

  function focusFile(path: string): void {
    task.spawn(() => focusFileInner(path))
  }

  async function refreshChatInner(): Promise<void> {
    const prId = state.prId
    if (!prId) return
    try {
      const res = await rpc("getChat", { prId })
      if (state.prId !== prId) return
      state.chat = (res?.messages ?? []) as ChatMessage[]
      state.chatPending = Boolean(res?.pending)
      state.sessionModel = (res?.model ?? null) as ModelRef | null
      changed.Fire()
    } catch {
      /* keep last known chat */
    }
  }

  function refreshChat(): void {
    task.spawn(() => refreshChatInner())
  }

  let pollToken = 0
  function pollChat(): void {
    const token = ++pollToken
    task.spawn(async () => {
      // Refresh until the reviewer turn completes.
      for (let i = 0; i < 600; i++) {
        await task.wait(1.2)
        if (token !== pollToken) return
        await refreshChatInner()
        if (!state.chatPending && i > 0) return
      }
    })
  }

  function sendChat(text: string): void {
    const trimmed = text.trim()
    const prId = state.prId
    if (!trimmed || !prId || state.sending) return
    // Typing a review summary: only the Publish button publishes.
    if (state.confirmSubmit) return
    if (state.requestingChanges) {
      editor.SetText("")
      recordVerdict("changes", trimmed)
      return
    }
    const path = state.focusedPath
    editor.SetText("")
    // Interrogating the reviewer: hold the autopilot and show the conversation.
    state.ap.playing = false
    state.rightTab = "chat"
    state.sending = true
    state.chat = [...state.chat, { id: `local-${Date.now()}`, role: "user", text: trimmed, path }]
    state.chatPending = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const model = state.reviewerModel
        const input: Record<string, unknown> = { prId, text: trimmed }
        if (model) input.model = model
        if (path) input.path = path
        await rpc("sendChat", input)
        pollChat()
      } catch (err: any) {
        state.chatPending = false
        Toast.Error("Reviewer unavailable", err?.message ?? "Could not send message")
      }
      state.sending = false
      changed.Fire()
    })
  }

  /** Ask the reviewer to explain the focused file from its per-file session history. */
  function askWhy(): void {
    const path = state.focusedPath
    if (!path) return
    const p = state.progress
    if (state.large && p) {
      const c = state.chunks[p.current]
      sendChat(
        `Why was chunk ${p.current + 1}/${state.chunks.length} of ${path} (${c?.header ?? ""}) changed? Use the edits that match this chunk: the instruction behind them, what the agent intended, and whether this part of the diff matches that intent.`,
      )
      return
    }
    sendChat(
      state.fileSessions.length > 0
        ? `Why was ${path} changed? Walk through each session that edited it: the instruction that led to each edit, what the agent intended, and whether the final diff matches that intent.`
        : `${path} was changed but no captured session edited it. What does the change do, and what in the PR or history could explain it?`,
    )
  }

  function refreshPR(): void {
    const prId = state.prId
    if (!prId) return
    task.spawn(async () => {
      try {
        await rpc("refreshPR", { prId })
        await selectPRInner(prId)
      } catch (err: any) {
        Toast.Error("Refresh failed", err?.message ?? "")
      }
    })
  }

  function toggleAddInput(): void {
    state.showAddInput = !state.showAddInput
    changed.Fire()
    if (state.showAddInput) focusOnly(addUrlEditor)
    else addUrlEditor.Blur()
  }

  function toggleMoved(): void {
    state.showMoved = !state.showMoved
    changed.Fire()
  }

  function submitAddPR(): void {
    const url = addUrlEditor.Text().trim()
    if (!url || state.addingPR) return
    state.addingPR = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const res = await rpc("addPR", { url })
        addUrlEditor.SetText("")
        state.showAddInput = false
        addUrlEditor.Blur()
        await loadPRsSync()
        if (res?.prId) await selectPRInner(res.prId)
      } catch (err: any) {
        Toast.Error("Could not add PR", err?.message ?? "Invalid URL")
      }
      state.addingPR = false
      changed.Fire()
    })
  }

  addUrlEditor.Submitted.Connect(() => submitAddPR())

  async function loadPRsSync(): Promise<void> {
    const res = await rpc("listPRs", {})
    state.prs = (res?.prs ?? []) as PRSummary[]
    changed.Fire()
  }

  function removePR(prId: string): void {
    task.spawn(async () => {
      try {
        await rpc("removePR", { prId })
        if (state.prId === prId) state.prId = null
        await loadPRsSync()
      } catch (err: any) {
        Toast.Error("Could not remove PR", err?.message ?? "")
      }
    })
  }

  function loadStatus(): void {
    task.spawn(async () => {
      try {
        state.status = await rpc("status", {})
        changed.Fire()
      } catch {
        /* server plugin not loaded */
      }
    })
  }

  function loadModels(): void {
    task.spawn(async () => {
      try {
        const res = await rpc("listModels", {})
        state.models = ((res?.models ?? []) as ModelOption[]).slice()
        state.defaultModel = (res?.default ?? null) as ModelRef | null
        changed.Fire()
      } catch {
        /* server plugin not loaded */
      }
    })
  }

  function findModel(m: ModelRef | null): ModelOption | undefined {
    return m ? state.models.find((o) => o.providerID === m.providerID && o.id === m.id) : undefined
  }

  function activeModel(): ModelRef | null {
    return state.reviewerModel ?? state.sessionModel ?? state.defaultModel
  }

  function titleCase(s: string): string {
    return s.length ? s[0].toUpperCase() + s.slice(1) : s
  }

  function modelLabel(m: ModelRef | null): { name: string; variant: string } {
    if (!m) return { name: "Default model", variant: "" }
    const opt = findModel(m)
    // Only the effort actually sent to the server; none means the provider's default.
    const variant = m.variant ?? ""
    return { name: opt?.name ?? m.id, variant: variant ? titleCase(variant) : "" }
  }

  const SEP = "\u0001"
  const encode = (m: ModelRef) => [m.providerID, m.id, m.variant ?? ""].join(SEP)
  const decode = (id: string): ModelRef => {
    const [providerID, mid, variant] = id.split(SEP)
    return variant ? { providerID, id: mid, variant } : { providerID, id: mid }
  }
  const same = (a: ModelRef | null, b: ModelRef | null) => Boolean(a && b && a.providerID === b.providerID && a.id === b.id)

  function setModel(m: ModelRef): void {
    state.reviewerModel = m
    const recent = [m, ...savedModel.Get().recent.filter((r) => !same(r, m))].slice(0, 6)
    savedModel.Set({ model: m, recent })
    changed.Fire()
  }

  function stopChat(): void {
    const prId = state.prId
    if (!prId) return
    task.spawn(async () => {
      try {
        await rpc("stopChat", { prId })
        await refreshChatInner()
      } catch (err: any) {
        Toast.Error("Could not stop the reviewer", err?.message ?? "")
      }
    })
  }

  // ------------------------------------------------------------ pre-review + autopilot

  function apStore(prId: string) {
    return Store.Value<{ path?: string | null; reviewed?: string[] }>(`autopilot:${prId}`, { path: null, reviewed: [] })
  }

  const LOCKFILE = /(^|\/)(bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|flake\.lock)$/

  function isLowTouch(f: PRFile): boolean {
    const b = state.briefs[f.path]
    if (b) return b.lowTouch
    return (f.status === "renamed" && f.additions === 0 && f.deletions === 0) || LOCKFILE.test(f.path)
  }

  /** Server order once briefs exist; before that, low-touch files last. */
  function reviewOrder(): string[] {
    const known = new Set(state.files.map((f) => f.path))
    const order = state.order.filter((p) => known.has(p))
    if (order.length === state.files.length) return order
    const rest = state.files.filter((f) => !order.includes(f.path))
    return [...order, ...rest.filter((f) => !isLowTouch(f)).map((f) => f.path), ...rest.filter((f) => isLowTouch(f)).map((f) => f.path)]
  }

  async function refreshPreReviewInner(prId: string): Promise<void> {
    try {
      const res = await rpc("getPreReview", { prId })
      if (state.prId !== prId) return
      const briefs: Record<string, Brief> = {}
      for (const b of (res?.briefs ?? []) as Brief[]) briefs[b.path] = b
      const hadBrief = state.focusedPath ? Boolean(state.briefs[state.focusedPath]) : true
      state.briefs = briefs
      state.order = (res?.order ?? []) as string[]
      state.prereview = { status: res.status, running: Boolean(res.running), done: res.done ?? 0, total: res.total ?? 0, model: res.model, error: res.error }
      // A brief that just landed for the focused file: re-plan (low-touch timing may change).
      if (!hadBrief && state.focusedPath && briefs[state.focusedPath]) planSteps(true)
      changed.Fire()
    } catch {
      /* server plugin not loaded */
    }
  }

  let preReviewQueued = false
  function refreshPreReview(prId?: string): void {
    const id = prId ?? state.prId
    if (!id || id !== state.prId || preReviewQueued) return
    preReviewQueued = true
    task.spawn(async () => {
      await task.wait(1)
      preReviewQueued = false
      await refreshPreReviewInner(id)
    })
  }

  function runPreReview(force?: boolean): void {
    const prId = state.prId
    if (!prId) return
    task.spawn(async () => {
      try {
        const model = state.reviewerModel
        const input: Record<string, unknown> = { prId }
        if (force) input.force = true
        if (model) input.model = model
        const res = await rpc("startPreReview", input)
        if (!res?.started) Toast.Show({ title: "Pre-review already running", description: "Briefs appear as each file finishes." })
        await refreshPreReviewInner(prId)
      } catch (err: any) {
        Toast.Error("Could not start the pre-review", err?.message ?? "")
      }
    })
  }

  async function startBriefing(prId: string): Promise<void> {
    const model = state.reviewerModel
    if (!model) return
    try {
      // Third-party reviews download the author's context comment first (server side), then brief with it.
      const res = await rpc("startPreReview", { prId, model })
      if (state.prId === prId && res?.remoteContext) {
        state.remoteContext = res.remoteContext as RemoteContextInfo
        changed.Fire()
      }
    } catch {
      /* server plugin not loaded */
    }
  }

  function providerName(providerID: string): string {
    for (const e of Models.List()) if (e.providerId === providerID && e.providerName) return e.providerName
    return providerID
  }

  function setupModels(): ModelOption[] {
    const q = modelFilter.Text().trim().toLowerCase()
    const words = q.split(/\s+/).filter(Boolean)
    const names = new Map<string, string>()
    const matches = state.models.filter((o) => {
      if (!words.length) return true
      let provider = names.get(o.providerID)
      if (provider === undefined) names.set(o.providerID, (provider = providerName(o.providerID).toLowerCase()))
      const hay = `${o.name} ${o.id} ${o.providerID} ${provider}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    })
    const recent = savedModel.Get().recent
    const rank = (o: ModelOption) => {
      if (same(o, state.defaultModel)) return 0
      const r = recent.findIndex((m) => same(m, o))
      return r >= 0 ? 1 + r / 10 : 2
    }
    return matches.sort((a, b) => rank(a) - rank(b) || a.providerID.localeCompare(b.providerID) || b.released - a.released || a.name.localeCompare(b.name))
  }

  function chooseSetupModel(m: ModelRef): void {
    state.setupModel = m
    changed.Fire()
  }

  /** Save the picked model; the open PR (if any) starts briefing with it. */
  function confirmModel(): void {
    let m = state.setupModel ?? state.defaultModel
    if (!m) return
    const opt = findModel(m)
    if (!m.variant && opt?.defaultVariant) m = { ...m, variant: opt.defaultVariant }
    setModel(m)
    const wasFirstRun = !state.pickerCancelable
    state.needsModel = false
    state.pickerCancelable = false
    changed.Fire()
    const prId = state.prId
    // Changing models later doesn't re-brief by itself (Re-brief does); the first pick starts the open PR.
    if (prId && wasFirstRun) task.spawn(async () => {
      await startBriefing(prId)
      await refreshPreReviewInner(prId)
    })
  }

  /** Seconds a file gets: 30s, more for bigger diffs; a glance for low-touch files. */
  function fileDuration(f: PRFile | undefined, stepSizes: number[]): number {
    if (!f) return 30
    if (isLowTouch(f)) return 6
    const changedLines = f.additions + f.deletions
    const base = 30 + Math.max(0, changedLines - 60) * 0.15
    if (state.large) return Math.min(900, Math.max(base, stepSizes.length * 20))
    return Math.min(300, base)
  }

  /** Split the file's time across its diff steps, in proportion to their size. */
  function planSteps(keepProgress = false): void {
    const f = state.files.find((x) => x.path === state.focusedPath)
    let sizes: number[] = []
    let lines: number[] = []
    if (state.large && state.chunks.length) {
      sizes = state.chunks.map((c) => Math.max(1, c.additions + c.deletions))
    } else {
      for (const row of state.diffRows) {
        if (row.kind === "hunk") {
          lines.push(row.line)
          sizes.push(0)
        } else if ((row.kind === "add" || row.kind === "del") && sizes.length) sizes[sizes.length - 1]++
      }
      sizes = sizes.map((n) => Math.max(1, n))
    }
    const duration = fileDuration(f, sizes)
    const n = Math.max(1, sizes.length)
    const floor = Math.min(6, duration / n)
    const spare = duration - floor * n
    const total = sizes.reduce((a, b) => a + b, 0) || 1
    const ends: number[] = []
    let acc = 0
    for (let i = 0; i < n; i++) {
      acc += floor + (spare * (sizes[i] ?? 1)) / total
      ends.push(acc)
    }
    state.ap.duration = duration
    state.ap.stepEnds = ends
    state.ap.stepLines = lines
    if (!keepProgress) {
      // A large file resumes at the chunk its review reached.
      const resume = state.large && state.progress ? Math.min(state.progress.current, n - 1) : 0
      state.ap.step = resume
      state.ap.elapsed = resume > 0 ? ends[resume - 1] : 0
    }
    state.ap.elapsed = Math.min(state.ap.elapsed, duration)
  }

  /** Show diff step `k`: scroll to its hunk, or open that chunk of a large file. */
  function applyStep(k: number, manual = false): void {
    state.ap.step = k
    if (state.large && state.progress) {
      if (state.progress.current !== k) focusChunkInner(k, manual ? undefined : k > 0 ? k - 1 : undefined)
      return
    }
    const line = state.ap.stepLines[k]
    if (line !== undefined) {
      const at = state.items.findIndex((it) => it.kind === "row" && it.row.line === line)
      if (at >= 0) state.scrollTo = at
    }
    changed.Fire()
  }

  function markReviewed(path: string): void {
    if (!state.ap.reviewed.includes(path)) state.ap.reviewed = [...state.ap.reviewed, path]
    if (state.prId) apStore(state.prId).Set({ path: state.ap.path, reviewed: state.ap.reviewed })
  }

  /** The files the autopilot walks: everything except low-touch files. */
  function walkable(order: string[]): string[] {
    const byPath = new Map(state.files.map((f) => [f.path, f]))
    return order.filter((p) => {
      const f = byPath.get(p)
      return f && !isLowTouch(f)
    })
  }

  /** Next walkable file after the pointer that hasn't been reviewed; past the end it starts over at the top. */
  function nextUnreviewed(): string | undefined {
    const order = reviewOrder()
    const walk = walkable(order)
    const at = state.ap.path ? order.indexOf(state.ap.path) : -1
    const after = walk.filter((p) => order.indexOf(p) > at)
    const before = walk.filter((p) => order.indexOf(p) <= at)
    return [...after, ...before].find((p) => p !== state.ap.path && !state.ap.reviewed.includes(p))
  }

  function finishFile(): void {
    const path = state.ap.path
    if (path) markReviewed(path)
    if (state.large && state.progress) focusChunkInner(state.progress.current, state.progress.current)
    const next = nextUnreviewed()
    if (!next) {
      state.ap.playing = false
      changed.Fire()
      Toast.Show({ title: "Review complete", description: `All ${state.files.length} files reviewed.` })
      return
    }
    task.spawn(() => focusFileInner(next))
  }

  function togglePlay(): void {
    state.ap.playing = !state.ap.playing
    if (state.ap.playing) {
      state.rightTab = "brief"
      if (!state.ap.path) {
        const first = walkable(reviewOrder()).find((p) => !state.ap.reviewed.includes(p))
        if (first) task.spawn(() => focusFileInner(first))
      } else if (state.ap.elapsed >= state.ap.duration) {
        finishFile()
      }
    }
    changed.Fire()
  }

  /** Next walkable file; when the next one would be low touch (or the end), back to the first. */
  function skipFile(): void {
    const order = reviewOrder()
    const walk = walkable(order)
    if (walk.length === 0) return
    const at = state.ap.path ? order.indexOf(state.ap.path) : -1
    const next = walk.find((p) => order.indexOf(p) > at) ?? walk[0]
    if (next !== state.ap.path) task.spawn(() => focusFileInner(next))
    else restartFile()
  }

  /** Previous walkable file; from the first one (or a low-touch file before any), restart. */
  function prevFile(): void {
    const order = reviewOrder()
    const walk = walkable(order)
    const at = state.ap.path ? order.indexOf(state.ap.path) : 0
    const prev = [...walk].reverse().find((p) => order.indexOf(p) < at)
    if (prev) task.spawn(() => focusFileInner(prev))
    else restartFile()
  }

  function restartFile(): void {
    state.ap.elapsed = 0
    applyStep(0, true)
    ticked.Fire()
    changed.Fire()
  }

  function jumpStep(index: number): void {
    if (index < 0 || index >= state.ap.stepEnds.length) return
    state.ap.elapsed = index === 0 ? 0 : state.ap.stepEnds[index - 1]
    applyStep(index, true)
    ticked.Fire()
  }

  // ------------------------------------------------------------ verdicts

  function verdictFiles(): PRFile[] {
    return state.files.filter((f) => !isLowTouch(f))
  }

  function recordVerdict(verdict: "approved" | "changes" | "none", note?: string): void {
    const prId = state.prId
    const path = state.focusedPath
    if (!prId || !path) return
    const next = { ...state.verdicts }
    if (verdict === "none") delete next[path]
    else next[path] = { verdict, note, at: Date.now() }
    state.verdicts = next
    state.requestingChanges = false
    state.confirmSubmit = false
    if (verdict !== "none") {
      markReviewed(path)
      const after = nextUndecided()
      if (after) task.spawn(() => focusFileInner(after))
      else {
        state.ap.playing = false
        Toast.Show({ title: "Every file has a verdict", description: "Submit the review to GitHub from the right pane." })
      }
    }
    changed.Fire()
    task.spawn(async () => {
      try {
        const input: Record<string, unknown> = { prId, path, verdict }
        if (note) input.note = note
        await rpc("setVerdict", input)
      } catch (err: any) {
        Toast.Error("Could not save the verdict", err?.message ?? "")
      }
    })
  }

  /** Next walkable file without a verdict, after the pointer then from the top. */
  function nextUndecided(): string | undefined {
    const order = reviewOrder()
    const walk = walkable(order)
    const at = state.ap.path ? order.indexOf(state.ap.path) : -1
    const after = walk.filter((p) => order.indexOf(p) > at)
    const before = walk.filter((p) => order.indexOf(p) <= at)
    return [...after, ...before].find((p) => p !== state.focusedPath && !state.verdicts[p])
  }

  function approveFile(): void {
    recordVerdict("approved")
  }

  /** With text in the composer, that text is the request; otherwise the composer asks for it. */
  function requestChanges(): void {
    const text = editor.Text().trim()
    if (text) {
      editor.SetText("")
      recordVerdict("changes", text)
      return
    }
    state.requestingChanges = true
    state.ap.playing = false
    changed.Fire()
    focusOnly(editor)
  }

  function cancelRequest(): void {
    state.requestingChanges = false
    changed.Fire()
  }

  function clearVerdict(): void {
    recordVerdict("none")
  }

  function reviewPlan(): { event: PlanEvent; body: string; decided: number; total: number; summary: string; self: boolean } {
    const files = verdictFiles()
    const decided = files.filter((f) => state.verdicts[f.path]).length
    const changes = files.filter((f) => state.verdicts[f.path]?.verdict === "changes")
    const approved = files.filter((f) => state.verdicts[f.path]?.verdict === "approved").length
    const low = state.files.length - files.length
    const summary = `Reviewed ${decided} of ${files.length} file${files.length === 1 ? "" : "s"} (${approved} approved${changes.length ? `, ${changes.length} with changes requested` : ""})${low ? `; ${low} low-touch file${low === 1 ? "" : "s"} glanced over` : ""}.`
    const noteOf = (path: string) => state.verdicts[path]?.note || "needs changes"
    const lines: string[] = []
    if (changes.length) {
      lines.push("Changes requested:", "")
      for (const f of changes) lines.push(`- \`${f.path}\`: ${noteOf(f.path)}`)
      lines.push("")
    }
    // While the preview is open, the composer holds the summary (the one field that takes typing everywhere).
    const head = (state.confirmSubmit ? editor.Text().trim() : "") || summary
    if (head) lines.push(head)
    // GitHub refuses approvals and change requests on your own PR: a self-review approval publishes the
    // distilled context for the next reviewer instead; self change requests go up as a plain comment.
    const self = Boolean(state.viewer?.isAuthor)
    const event: PlanEvent = self ? (changes.length ? "COMMENT" : "CONTEXT") : changes.length ? "REQUEST_CHANGES" : "APPROVE"
    return { event, body: lines.join("\n").trim(), decided, total: files.length, summary, self }
  }

  /** Opens the preview in the right pane; the composer becomes the summary field. */
  function askSubmit(): void {
    editor.SetText("")
    state.requestingChanges = false
    state.confirmSubmit = true
    state.ap.playing = false
    changed.Fire()
  }

  function cancelSubmit(): void {
    state.confirmSubmit = false
    editor.SetText("")
    changed.Fire()
  }

  /** Publishes to GitHub: only from the explicit confirm step. */
  function submitReview(): void {
    const prId = state.prId
    if (!prId || state.submitting) return
    const plan = reviewPlan()
    state.submitting = true
    changed.Fire()
    task.spawn(async () => {
      try {
        if (plan.event === "CONTEXT") {
          const note = editor.Text().trim()
          const res = await rpc("publishContext", note ? { prId, note } : { prId })
          state.contextComment = { id: 0, url: res.url, at: Date.now(), resolved: res.resolved }
          state.submittedReview = { event: "CONTEXT", at: Date.now() }
          Toast.Show({
            title: `${res.updated ? "Updated" : "Posted"} the review context${res.resolved ? " and resolved it" : ""}`,
            description: res.resolved ? res.url : `Posted, but GitHub would not resolve it: ${res.url}`,
          })
        } else {
          await rpc("submitReview", { prId, event: plan.event, body: plan.body })
          state.submittedReview = { event: plan.event, at: Date.now() }
          Toast.Show({
            title: plan.event === "APPROVE" ? "PR approved on GitHub" : plan.event === "COMMENT" ? "Review comment posted" : "Changes requested on GitHub",
            description: state.pr?.url ?? "",
          })
        }
        state.confirmSubmit = false
        editor.SetText("")
      } catch (err: any) {
        Toast.Error("GitHub rejected the review", err?.message ?? "")
      }
      state.submitting = false
      changed.Fire()
    })
  }

  function openModelPicker(): void {
    if (state.models.length === 0) loadModels()
    state.setupModel = activeModel()
    state.pickerCancelable = true
    state.needsModel = true
    state.ap.playing = false
    changed.Fire()
  }

  function cancelModelPicker(): void {
    state.needsModel = false
    state.pickerCancelable = false
    changed.Fire()
  }

  function setRightTab(tab: "brief" | "chat"): void {
    state.rightTab = tab
    changed.Fire()
  }

  // The clock: half-second ticks while playing.
  const TICK = 0.5
  task.spawn(async () => {
    for (;;) {
      await task.wait(TICK)
      const ap = state.ap
      if (!ap.playing || !state.prId || !ap.path) continue
      const briefPending = !state.briefs[ap.path] && Boolean(state.prereview?.running)
      const waiting = state.loadingDiff || briefPending
      if (waiting !== ap.waiting) {
        ap.waiting = waiting
        ticked.Fire()
      }
      if (waiting) continue
      ap.elapsed = Math.min(ap.duration, ap.elapsed + TICK)
      const found = ap.stepEnds.findIndex((end) => ap.elapsed < end)
      const step = found < 0 ? Math.max(0, ap.stepEnds.length - 1) : found
      if (step !== ap.step && ap.elapsed < ap.duration) applyStep(step)
      ticked.Fire()
      if (ap.elapsed >= ap.duration) finishFile()
    }
  })

  // Enter submits through the field's onSubmit (see views.ts); no Submitted hookup, so a press sends once.

  return {
    state,
    changed,
    ticked,
    editor,
    addUrlEditor,
    modelFilter,
    loadPRs,
    selectPR,
    focusFile,
    refreshChat,
    sendChat,
    askWhy,
    focusChunk,
    nextChunk,
    prevChunk,
    refreshPR,
    toggleAddInput,
    toggleMoved,
    submitAddPR,
    removePR,
    loadStatus,
    loadModels,
    setupModels,
    approveFile,
    requestChanges,
    clearVerdict,
    cancelRequest,
    verdictFiles,
    reviewPlan,
    askSubmit,
    cancelSubmit,
    submitReview,
    providerName,
    chooseSetupModel,
    confirmModel,
    activeModel,
    modelLabel,
    openModelPicker,
    cancelModelPicker,
    stopChat,
    isLowTouch,
    reviewOrder,
    refreshPreReview,
    runPreReview,
    togglePlay,
    skipFile,
    prevFile,
    restartFile,
    jumpStep,
    setRightTab,
  }
}