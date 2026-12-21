// MeatFirewall GUI views: the three-panel review window.
import ui from "@opencode/ui"
import type { Brief, Controller, DisplayItem, FileSession, PRFile } from "./state.ts"
import type { DiffRow } from "./diff.ts"

const LABEL = Object.freeze({ size: 11, color: "text-weak" as const })
const MONO = Object.freeze({ size: 12, mono: true })

function statusLetter(status: string): { letter: string; color: "status-success" | "status-danger" | "status-warning" | "text-weak" } {
  switch (status) {
    case "added":
      return { letter: "A", color: "status-success" }
    case "removed":
      return { letter: "D", color: "status-danger" }
    case "renamed":
      return { letter: "R", color: "status-warning" }
    case "copied":
      return { letter: "C", color: "status-warning" }
    default:
      return { letter: "M", color: "text-weak" }
  }
}

const SEVERITY = [
  { label: "low touch", short: "·", color: "text-weaker" },
  { label: "trivial", short: "triv", color: "text-weaker" },
  { label: "low", short: "low", color: "status-info" },
  { label: "medium", short: "med", color: "status-warning" },
  { label: "high", short: "high", color: "status-danger" },
  { label: "critical", short: "crit", color: "status-danger" },
] as const

function severityOf(b: Brief | undefined) {
  return b ? SEVERITY[Math.min(5, Math.max(0, b.severity))] : undefined
}

function splitPath(p: string): { dir: string; base: string } {
  const i = p.lastIndexOf("/")
  return i < 0 ? { dir: "", base: p } : { dir: p.slice(0, i), base: p.slice(i + 1) }
}

/** A rename with no content change. */
export function isPureRename(f: PRFile): boolean {
  return f.status === "renamed" && f.additions === 0 && f.deletions === 0
}

/** Where a renamed file came from, said as briefly as possible. */
function renameNote(file: PRFile): string | null {
  if (!file.previousPath || file.previousPath === file.path) return null
  const from = splitPath(file.previousPath)
  const to = splitPath(file.path)
  if (from.base !== to.base) return `← ${from.dir === to.dir ? from.base : file.previousPath}`
  return `← ${from.dir || "."}/`
}

function fileRow(view: View, ctrl: Controller, file: PRFile): UiNode {
  const selected = ctrl.state.focusedPath === file.path
  const { letter, color } = statusLetter(file.status)
  const { dir, base } = splitPath(file.path)
  const moved = renameNote(file)
  const { state } = ctrl
  const pointed = state.ap.path === file.path
  const reviewed = state.ap.reviewed.includes(file.path)
  const brief = state.briefs[file.path]
  const sev = severityOf(brief)
  const briefing = !brief && Boolean(state.prereview?.running)
  return ui.row(
    {
      key: file.path,
      w: "full",
      px: 10,
      py: 6,
      gap: 8,
      align: "center",
      cursor: "pointer",
      hover: "surface-hover",
      selected,
      onPress: view.Handler(() => ctrl.focusFile(file.path)),
      label: `${file.path}${file.previousPath && file.previousPath !== file.path ? `, renamed from ${file.previousPath}` : ""}, +${file.additions} -${file.deletions}, ${sessionsLabel(file.sessionCount ?? 0)}`,
      help: file.previousPath && file.previousPath !== file.path ? `${file.previousPath}\n→ ${file.path}` : file.path,
    },
    [
      // The autopilot pointer; a check once the file was reviewed.
      ui.text(pointed ? "▶" : reviewed ? "✓" : "", { size: 10, color: pointed ? "accent" : "status-success", w: 10 }),
      ui.text(letter, { size: 11, mono: true, color, w: 12 }),
      // Name first so it never truncates away; the folder (or the rename origin) is dim and gives way.
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 0 }, [
        ui.text(base, { ...MONO, truncate: true, color: selected || pointed ? "text-strong" : reviewed ? "text-weak" : "text-base", weight: pointed ? "semibold" : undefined }),
        dir || moved ? ui.text(moved ?? dir, { size: 10, mono: true, truncate: true, color: "text-weaker" }) : null,
      ]),
      sev && !brief?.lowTouch
        ? ui.text(sev.short, { size: 10, mono: true, color: sev.color, weight: brief!.severity >= 4 ? "semibold" : undefined, help: `${sev.label}: ${brief!.title}` })
        : briefing
          ? ui.text("…", { size: 10, color: "text-weaker", help: "Pre-reviewing" })
          : null,
      // Sessions that edited the file; "0" flags a change no captured session explains.
      file.large
        ? ui.text(file.totalChunks ? `${file.reviewedChunks ?? 0}/${file.totalChunks}` : "large", {
            size: 10,
            mono: true,
            color: file.totalChunks && file.reviewedChunks === file.totalChunks ? "status-success" : "status-info",
          })
        : null,
      ui.text(`◆${file.sessionCount ?? 0}`, {
        size: 10,
        mono: true,
        color: (file.sessionCount ?? 0) === 0 ? "status-warning" : "text-weaker",
      }),
      ui.text(`+${file.additions}`, { size: 11, mono: true, color: "status-success" }),
      ui.text(`-${file.deletions}`, { size: 11, mono: true, color: "status-danger" }),
    ],
  )
}

function sessionsLabel(n: number): string {
  return n === 0 ? "no session edited it" : `edited in ${n} session${n === 1 ? "" : "s"}`
}

function ago(ts: number | null | undefined): string {
  if (!ts) return ""
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function sessionRow(s: FileSession): UiNode {
  const subagents = new Set(s.touches.map((t) => t.subagent).filter(Boolean)).size
  const firstAsk = describeAsk(s)
  const counts = [
    `${s.edits} edit${s.edits === 1 ? "" : "s"}`,
    s.shellMentions ? `${s.shellMentions} shell` : "",
    subagents ? `${subagents} subagent${subagents === 1 ? "" : "s"}` : "",
    ago(s.lastAt),
  ]
    .filter(Boolean)
    .join(" · ")
  return ui.col({ key: `${s.agent}:${s.sessionId}`, gap: 2, py: 2 }, [
    ui.row({ gap: 6, align: "center" }, [
      ui.text(s.agent === "claude-code" ? "Claude" : s.agent === "opencode" ? "OpenCode" : s.agent === "antigravity" ? "Antigravity" : s.agent, { size: 11, weight: "semibold", color: "text-base" }),
      ui.text(s.sessionId.slice(0, 12), { size: 11, mono: true, color: "text-weak" }),
      ui.text(counts, { size: 11, color: "text-weak", truncate: true, grow: 1, shrink: true }),
    ]),
    firstAsk ? ui.text(`“${firstAsk.slice(0, 160)}”`, { size: 11, color: "text-weaker", truncate: true }) : null,
  ])
}

const TRIVIAL = /^(y|yes|yep|yeah|ok|okay|sure|go|go ahead|do it|continue|proceed|lgtm|sounds good|please|thanks|perfect|great|nice|cool|k)\b[\s.!,]*$/i

/** The most telling instruction behind a session's edits: skip "yes"-style replies, fall back to the agent's own words. */
function describeAsk(s: FileSession): string {
  const clean = (t: string | null | undefined) => (t ?? "").replace(/\s+/g, " ").trim()
  for (const t of s.touches) {
    const p = clean(t.prompt)
    if (p.length >= 12 && !TRIVIAL.test(p)) return p
  }
  for (const t of s.touches) {
    const r = clean(t.rationale)
    if (r) return r
  }
  return clean(s.touches.find((t) => t.prompt)?.prompt)
}

function fileSessionsStrip(view: View, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  if (!state.focusedPath) return null
  const sessions = state.fileSessions
  return ui.frame({ direction: "col", px: 16, py: 6, gap: 4, border: "border-weak", borderSides: [0, 0, 1, 0] }, [
    ui.row({ gap: 8, align: "center" }, [
      ui.text("Touched by", { ...LABEL, weight: "semibold", grow: 1 }),
      state.loadingFileSessions ? ui.loader({ size: 10 }) : null,
      ui.button({
        text: "Ask why",
        size: "small",
        variant: "ghost",
        disabled: !state.prId || state.sending || state.loadingFileSessions,
        onPress: view.Handler(() => ctrl.askWhy()),
      }),
    ]),
    !state.loadingFileSessions && sessions.length === 0
      ? ui.text("No captured session edited this file — the change is unexplained by the authoring history.", {
          size: 11,
          color: "status-warning",
          wrap: true,
        })
      : null,
    ...sessions.slice(0, 4).map((s) => sessionRow(s)),
    sessions.length > 4 ? ui.text(`+${sessions.length - 4} more`, { size: 11, color: "text-weaker" }) : null,
  ])
}

/**
 * Text fields never live inside a view.Memo: a memoized subtree keeps its old drawing until it rebuilds,
 * so a field there shows no typing, and rebuilding it on every keystroke loses the keystrokes.
 */
function leftPanel(view: View, ctrl: Controller, k: string, v: string): UiNode {
  const { state } = ctrl
  const totals = state.files.reduce(
    (acc, f) => ({ add: acc.add + f.additions, del: acc.del + f.deletions }),
    { add: 0, del: 0 },
  )
  const options = state.prs.map((p) => ({
    value: p.id,
    label: `${p.repo}#${p.number}${p.title ? ` — ${p.title}` : ""}`.slice(0, 80),
  }))
  return ui.frame({ direction: "col", w: compact ? 230 : 280, minW: 200, fill: "bg-weak", border: "border-weak", borderSides: [0, 1, 0, 0] }, [
    view.Memo(`${k}left-head`, v, () => ui.col({ px: 12, pt: 12, pb: 8, gap: 8, w: "full" }, [
      // Indented past the macOS window controls so they don't cover the name.
      ui.row({ gap: 8, align: "center", pl: inset, minH: 22 }, [
        ui.icon("meatfirewall:logo", { size: 16 }),
        ui.text("MeatFirewall", { size: 13, weight: "semibold", color: "text-strong", grow: 1 }),
        ui.badge({ text: `${state.prs.length}`, variant: "subtle" }),
      ]),
      ui.select({
        value: state.prId ?? undefined,
        placeholder: state.loadingPRs ? "Loading PRs…" : "Select a PR",
        options,
        onChange: view.Handler((ev) => {
          if (ev.value) ctrl.selectPR(ev.value)
        }),
      }),
      ui.row({ gap: 6 }, [
        ui.button({ text: "Add PR", size: "small", variant: "outline", onPress: view.Handler(() => ctrl.toggleAddInput()) }),
        ui.button({ text: "Refresh", size: "small", variant: "ghost", onPress: view.Handler(() => ctrl.loadPRs()) }),
        ui.spacer({ grow: 1 }),
        state.prId
          ? ui.button({
              text: "Remove",
              size: "small",
              variant: "ghost-muted",
              onPress: view.Handler(() => ctrl.removePR(state.prId!)),
            })
          : null,
      ]),
    ])),
    // Live (not memoized): the add-URL field.
    state.showAddInput
      ? ui.row({ px: 12, pb: 8, gap: 6, align: "center", w: "full", minW: 0 }, [
          ui.col({ grow: 1, shrink: true, minW: 0 }, [
            ui.field({ key: "mf-add-url", editor: ctrl.addUrlEditor, placeholder: "github.com/owner/repo/pull/123", w: "full", onSubmit: view.Handler(() => ctrl.submitAddPR()) }),
          ]),
          ui.button({
            text: "Add",
            size: "small",
            variant: "primary",
            loading: state.addingPR,
            onPress: view.Handler(() => ctrl.submitAddPR()),
          }),
        ])
      : null,
    view.Memo(`${k}left-body`, v, () => ui.col({ grow: 1, w: "full", minH: 0 }, [
    ui.divider(),
    ui.row({ px: 12, py: 8, gap: 8, align: "center" }, [
      ui.text(`Files (${state.files.length})`, { ...LABEL, weight: "semibold" }),
      preReviewStatus(view, ctrl),
      ui.spacer({ grow: 1 }),
      ui.text(`+${totals.add}`, { size: 11, mono: true, color: "status-success" }),
      ui.text(`-${totals.del}`, { size: 11, mono: true, color: "status-danger" }),
    ]),
    state.loadingPR
      ? ui.col({ grow: 1, center: true }, [ui.loader({ size: 20 })])
      : fileList(view, ctrl),
    verdictBar(view, ctrl),
    state.pr
      ? ui.frame({ px: 12, py: 6, border: "border-weak", borderSides: [1, 0, 0, 0] }, [
          ui.text(`${state.pr.sessions.length} authoring session${state.pr.sessions.length === 1 ? "" : "s"} (${state.pr.sessions.filter((s: any) => (s.touchedFiles ?? 0) > 0).length} edited PR files) · via ${state.pr.agent}`, {
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
        ])
      : null,
    ])),
  ])
}

function fileList(view: View, ctrl: Controller): UiNode {
  const { state } = ctrl
  const byPath = new Map(state.files.map((f) => [f.path, f]))
  const known = new Set(state.order)
  const ordered = [...state.order.map((p) => byPath.get(p)).filter((f): f is PRFile => Boolean(f)), ...state.files.filter((f) => !known.has(f.path))]
  const main = ordered.filter((f) => !ctrl.isLowTouch(f))
  const low = ordered.filter((f) => ctrl.isLowTouch(f))
  const rowVersion = (f: PRFile) =>
    `${f.path}:${f.additions}:${f.deletions}:${f.sessionCount ?? 0}:${f.reviewedChunks ?? 0}/${f.totalChunks ?? 0}:${state.focusedPath === f.path}:${state.ap.path === f.path}:${state.ap.reviewed.includes(f.path)}:${state.briefs[f.path]?.severity ?? "-"}:${state.prereview?.running ?? false}`
  const open = state.showMoved || low.some((f) => f.path === state.ap.path || f.path === state.focusedPath)
  return ui.col({ scrollY: true, grow: 1, pb: 8 }, [
    ...ui.each(main, (f) => f.path, rowVersion, (f) => fileRow(view, ctrl, f)),
    low.length > 0
      ? ui.row(
          {
            key: "low-touch-header",
            w: "full",
            px: 10,
            py: 6,
            mt: main.length ? 4 : 0,
            gap: 6,
            align: "center",
            cursor: "pointer",
            hover: "surface-hover",
            onPress: view.Handler(() => ctrl.toggleMoved()),
            label: `${low.length} low-touch files, ${open ? "expanded" : "collapsed"}`,
            help: "Moves without content changes, lockfiles and generated output. The autopilot gives each a quick glance at the end.",
          },
          [
            ui.text(open ? "▾" : "▸", { size: 11, mono: true, color: "text-weak", w: 12 }),
            ui.text(`Low touch (${low.length})`, { ...LABEL, weight: "semibold", grow: 1, truncate: true }),
            ui.text(movedSummary(low.filter(isPureRename)), { size: 10, mono: true, color: "text-weaker", truncate: true, shrink: true }),
          ],
        )
      : null,
    ...(open && low.length > 0 ? ui.each(low, (f) => f.path, rowVersion, (f) => fileRow(view, ctrl, f)) : []),
  ])
}

/** "(main)/ → (marketing)/" when every move shares one folder change. */
function movedSummary(moved: PRFile[]): string {
  const pairs = new Set(
    moved.map((f) => {
      const from = f.previousPath ?? ""
      const to = f.path
      // Drop the common suffix; the segment where they differ is the folder that moved.
      let i = from.length
      let j = to.length
      while (i > 0 && j > 0 && from[i - 1] === to[j - 1]) {
        i--
        j--
      }
      const segment = (p: string, n: number) => {
        const end = p.indexOf("/", n)
        return end < 0 ? "" : splitPath(p.slice(0, end)).base
      }
      const a = segment(from, i)
      const b = segment(to, j)
      return a && b ? `${a}/ → ${b}/` : ""
    }),
  )
  return pairs.size === 1 ? [...pairs][0] : ""
}

function preReviewStatus(view: View, ctrl: Controller): UiNode | null {
  const p = ctrl.state.prereview
  if (!ctrl.state.prId) return null
  if (p?.running) {
    return ui.row({ gap: 4, align: "center", shrink: true, minW: 0 }, [
      ui.loader({ size: 10 }),
      ui.text(`briefing ${p.done}/${p.total}`, { size: 10, color: "text-weak", truncate: true }),
    ])
  }
  const errors = Object.values(ctrl.state.briefs).filter((b) => b.error).length
  return ui.button({
    text: !p || p.status === "idle" ? "Pre-review" : errors ? `Retry ${errors}` : "Re-brief",
    size: "small",
    variant: "ghost",
    help: !p || p.status === "idle" ? "Brief every file with the reviewer model" : errors ? "Retry the files whose brief failed" : "Redo every brief with the current reviewer model",
    onPress: view.Handler(() => ctrl.runPreReview(Boolean(p && p.status !== "idle" && !errors))),
  })
}

function diffRowNode(row: DiffRow, currentStepLine?: number): UiNode {
  if (row.kind === "header") {
    return ui.row({ w: "full", px: 12, py: 2, fill: "bg-weak" }, [
      ui.text(row.text, { size: 11, mono: true, color: "text-weaker", wrap: true }),
    ])
  }
  if (row.kind === "hunk") {
    // The step the autopilot is on stands out.
    const current = row.line === currentStepLine
    return ui.row({ w: "full", px: 12, py: 3, gap: 6, fill: current ? "accent-subtle" : "surface-1" }, [
      current ? ui.text("▶", { size: 10, color: "accent" }) : null,
      ui.text(row.text, { size: 11, mono: true, color: current ? "text-strong" : "text-weak", wrap: true, grow: 1, shrink: true }),
    ])
  }
  if (row.kind === "note") {
    return ui.row({ w: "full", px: 12, py: 1 }, [
      ui.text(row.text, { size: 11, mono: true, color: "text-weaker", wrap: true }),
    ])
  }
  const fill = row.kind === "add" ? "status-success-bg" : row.kind === "del" ? "status-danger-bg" : undefined
  const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "
  const signColor = row.kind === "add" ? "status-success" : row.kind === "del" ? "status-danger" : "text-weaker"
  const num = (n: number | null) =>
    ui.text(n == null ? "" : String(n), { size: 11, mono: true, color: "text-weaker", w: 44, textAlign: "end" })
  return ui.row({ w: "full", px: 8, gap: 4, align: "start", fill }, [
    num(row.oldNum),
    num(row.newNum),
    ui.text(sign, { size: 12, mono: true, color: signColor, w: 10 }),
    ui.text(row.text.length > 0 ? row.text : " ", { size: 12, mono: true, color: "text-base", wrap: true, grow: 1, shrink: true }),
  ])
}

function chunkHeaderNode(view: View, ctrl: Controller, item: Extract<DisplayItem, { kind: "chunk" }>): UiNode {
  const { chunk, status, expanded } = item
  const total = ctrl.state.chunks.length
  const badge =
    status === "current"
      ? ui.badge({ text: "reviewing", variant: "accent" })
      : status === "reviewed"
        ? ui.text("✓ reviewed", { size: 11, color: "status-success" })
        : ui.text("pending", { size: 11, color: "text-weaker" })
  return ui.row(
    {
      w: "full",
      px: 12,
      py: 5,
      gap: 8,
      align: "center",
      mt: 1,
      fill: status === "current" ? "surface-2" : "surface-1",
      cursor: status === "current" ? "default" : "pointer",
      hover: status === "current" ? undefined : "surface-hover",
      onPress: status === "current" ? undefined : view.Handler(() => ctrl.focusChunk(chunk.index)),
      label: `Chunk ${chunk.index + 1} of ${total}, ${status}`,
    },
    [
      ui.text(expanded ? "▾" : "▸", { size: 11, mono: true, color: "text-weak", w: 10 }),
      ui.text(`${chunk.index + 1}/${total}`, { size: 11, mono: true, weight: "semibold", color: "text-base" }),
      ui.text(chunk.header, { size: 11, mono: true, color: "text-weak", truncate: true, grow: 1, shrink: true }),
      ui.text(`+${chunk.additions}`, { size: 11, mono: true, color: "status-success" }),
      ui.text(`-${chunk.deletions}`, { size: 11, mono: true, color: "status-danger" }),
      badge,
    ],
  )
}

function itemNode(view: View, ctrl: Controller, item: DisplayItem): UiNode {
  return item.kind === "chunk" ? chunkHeaderNode(view, ctrl, item) : diffRowNode(item.row, ctrl.state.ap.stepLines[ctrl.state.ap.step])
}

/** Progress + navigation for a large file under chunked review. */
function chunkToolbar(view: View, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  const p = state.progress
  if (!state.large || !p || state.chunks.length === 0) return null
  const total = state.chunks.length
  const allDone = p.reviewed.length >= total
  return ui.row({ px: 16, py: 6, gap: 8, align: "center", fill: "bg-weak" }, [
    ui.text(`Large change (${total} chunks) · reviewing ${p.current + 1}/${total} · ${p.reviewed.length} reviewed`, {
      size: 11,
      color: "text-weak",
      grow: 1,
      truncate: true,
    }),
    ui.button({ text: "Prev", size: "small", variant: "ghost", disabled: p.current === 0, onPress: view.Handler(() => ctrl.prevChunk()) }),
    ui.button({
      text: allDone ? "All reviewed" : "Reviewed → next",
      size: "small",
      variant: "primary",
      disabled: allDone,
      onPress: view.Handler(() => ctrl.nextChunk()),
    }),
  ])
}

function middlePanel(view: View, ctrl: Controller): UiNode {
  const { state } = ctrl
  const title = state.details?.title ?? (state.pr ? `${state.pr.repo}#${state.pr.number}` : "No PR selected")
  const focusedFile = state.files.find((f) => f.path === state.focusedPath)
  const focusedFrom = focusedFile?.previousPath && focusedFile.previousPath !== focusedFile.path ? focusedFile.previousPath : null
  return ui.col({ grow: 1, w: "full", minH: 0 }, middleBody(view, ctrl, title, focusedFile, focusedFrom))
}

function middleBody(view: View, ctrl: Controller, title: string, focusedFile: PRFile | undefined, focusedFrom: string | null): (UiNode | null)[] {
  const { state } = ctrl
  return [
    ui.col({ px: 16, pt: 12, pb: 8, gap: 4 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.text(title, { size: 14, weight: "semibold", color: "text-strong", truncate: true, grow: 1, shrink: true }),
        ui.button({ text: "Refresh", size: "small", variant: "ghost", onPress: view.Handler(() => ctrl.refreshPR()) }),
        state.pr
          ? ui.button({
              text: "GitHub",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => ctx_openExternal(state.pr.url)),
            })
          : null,
      ]),
      state.details
        ? ui.text(`${state.details.headRef} → ${state.details.baseRef} · ${state.details.state} · by ${state.details.author}`, {
            ...LABEL,
            truncate: true,
          })
        : null,
      state.error ? ui.text(state.error, { size: 12, color: "status-warning", wrap: true }) : null,
    ]),
    ui.divider(),
    state.focusedPath
      ? ui.row({ px: 16, py: 6, gap: 8, align: "center", fill: "surface-1" }, [
          ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
            ui.text(state.focusedPath, { ...MONO, color: "text-strong", truncate: true }),
            focusedFrom ? ui.text(`renamed from ${focusedFrom}`, { size: 11, mono: true, color: "text-weaker", truncate: true }) : null,
          ]),
        ])
      : null,
    chunkToolbar(view, ctrl),
    fileSessionsStrip(view, ctrl),
    focusedFile && isPureRename(focusedFile)
      ? ui.col({ grow: 1, center: true, gap: 8, pad: 24 }, [
          ui.text("Moved without content changes", { size: 14, weight: "semibold", color: "text-strong" }),
          ui.text(focusedFile.previousPath ?? "", { ...MONO, color: "status-danger", wrap: true, textAlign: "center" }),
          ui.text("↓", { size: 13, color: "text-weaker" }),
          ui.text(focusedFile.path, { ...MONO, color: "status-success", wrap: true, textAlign: "center" }),
          ui.text("Review what references the old path (imports, routes, config) rather than the contents.", {
            size: 12,
            color: "text-weak",
            wrap: true,
            maxW: 420,
            textAlign: "center",
          }),
        ])
      : state.focusedPath && state.items.length > 0
      ? ui.virtualList({
          count: state.items.length,
          estimatedRowHeight: 20,
          version: `${state.focusedPath}:${state.items.length}:${state.progress ? `${state.progress.current}:${state.progress.reviewed.join(",")}` : ""}:${state.ap.step}`,
          rowKey: (i) => {
            const it = state.items[i]
            return it.kind === "chunk" ? `c${it.chunk.index}` : `r${it.row.line}`
          },
          renderRow: (i) => itemNode(view, ctrl, state.items[i]),
          scrollToIndex: state.scrollTo,
          w: "full",
          grow: 1,
        })
      : ui.col({ grow: 1, center: true, gap: 8, pad: 24 }, [
          state.loadingPR
            ? ui.loader({ size: 24 })
            : ui.text(
                state.focusedPath
                  ? state.diffAvailable === false
                    ? "No diff available for this file (binary or too large)."
                    : "Loading diff…"
                  : "Select a file to review its diff.",
                { size: 13, color: "text-weak" },
              ),
        ]),
  ]
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

/** The autopilot: countdown, progress, and prev / play-pause / restart / skip. */
function autoplayBar(view: View, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  const ap = state.ap
  if (!state.prId || state.files.length === 0) return null
  const order = ctrl.reviewOrder()
  const at = ap.path ? order.indexOf(ap.path) : -1
  const pct = ap.duration > 0 ? Math.min(100, (ap.elapsed / ap.duration) * 100) : 0
  const steps = ap.stepEnds.length
  const brief = ap.path ? state.briefs[ap.path] : undefined
  const sev = severityOf(brief)
  const status = ap.waiting
    ? state.loadingDiff
      ? "Loading the diff…"
      : "Waiting for this file's brief…"
    : `File ${at + 1}/${order.length}${steps > 1 ? ` · ${state.large ? "chunk" : "step"} ${ap.step + 1}/${steps}` : ""}${sev ? ` · ${sev.label}` : ""}`
  const btn = (text: string, help: string, run: () => void, primary = false, disabled = false) =>
    ui.button({ text, size: "small", variant: primary ? "contrast" : "ghost", help, label: help, disabled, onPress: view.Handler(run) })
  return ui.frame({ direction: "col", w: "full", px: 12, pt: 8, pb: 10, gap: 8, fill: "bg-weak", border: "border-weak", borderSides: [1, 0, 0, 0] }, [
    // Time spent on this file.
    ui.frame({ w: "full", h: 4, radius: 2, fill: "surface-3", clip: true }, [
      ui.frame({ w: `${pct}%`, h: 4, radius: 2, fill: ap.playing ? "accent" : "text-weaker" }, []),
    ]),
    ui.row({ w: "full", gap: 4, align: "center" }, [
      btn("⏮", "Previous file", () => ctrl.prevFile(), false, at <= 0 && ap.elapsed < 1),
      btn(ap.playing ? "❚❚ Pause" : ap.path && ap.elapsed > 0 ? "▶ Resume" : "▶ Autopilot", ap.playing ? "Pause the autopilot" : "Walk the files automatically", () => ctrl.togglePlay(), true),
      btn("↻", "Restart this file", () => ctrl.restartFile(), false, !ap.path),
      btn("⏭", "Skip to the next file", () => ctrl.skipFile(), false, order.length < 2),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 1, pl: 8 }, [
        ui.text(status, { size: 11, color: ap.waiting ? "status-info" : "text-base", truncate: true }),
        ui.text(`${ap.reviewed.length}/${order.length} reviewed${ap.duration > 30 ? ` · ${clock(ap.duration)} for this file` : ""}`, {
          size: 10,
          color: "text-weaker",
          truncate: true,
        }),
      ]),
      ui.text(clock(ap.duration - ap.elapsed), { size: 18, mono: true, tabular: true, weight: "semibold", color: ap.playing ? "text-strong" : "text-weak" }),
    ]),
  ])
}

// macOS draws the window controls (traffic lights) over the top-left of the content.
let titlebarInset = 0
let inset = 0
export function setPlatform(platform: string): void {
  titlebarInset = platform === "macos" ? 64 : 0
}

// Set by init.ts so views can open links without threading the service through.
let ctx_openExternal: (url: string) => void = () => {}
export function setOpenExternal(fn: (url: string) => void): void {
  ctx_openExternal = fn
}

function chatMessage(msg: { id: string; role: string; text: string; pending?: boolean }): UiNode {
  if (msg.role === "user") {
    // As OpenCode draws a user turn: a quiet rounded card at the end of the column.
    return ui.row({ w: "full", justify: "end" }, [
      ui.frame({ fill: "surface-2", radius: 12, px: 12, py: 8, maxW: 300, shrink: true }, [
        ui.text(msg.text, { size: 13, color: "text-strong", wrap: true, selectable: true }),
      ]),
    ])
  }
  // Assistant turns are plain markdown on the background, no avatar or label.
  if (!msg.text && msg.pending) return ui.shimmer("Thinking…", { size: 13, color: "text-weak" })
  return ui.markdown({ source: msg.text || "…", streaming: Boolean(msg.pending), size: 13, w: "full" })
}

/** The composer, laid out like OpenCode's: a bordered box with the field on top and a toolbar below. */
function composer(view: View, ctrl: Controller): UiNode {
  const { state, editor } = ctrl
  const { name, variant } = ctrl.modelLabel(ctrl.activeModel())
  const busy = state.chatPending && !state.requestingChanges
  const file = state.focusedPath?.split("/").pop()
  const placeholder = !state.prId
    ? "Select a PR first"
    : state.confirmSubmit
      ? `Review summary (optional): ${ctrl.reviewPlan().summary}`
      : state.requestingChanges
      ? `What should change in ${file}? (Enter records it)`
      : file
        ? `Ask about ${file}…`
        : "Ask the reviewer…"
  return ui.frame(
    {
      direction: "col",
      m: 10,
      mt: 4,
      radius: 14,
      border: state.requestingChanges ? "status-warning" : "border-base",
      fill: "surface-1",
      gap: 0,
    },
    [
      state.requestingChanges
        ? ui.row({ px: 14, pt: 8, gap: 6, align: "center", w: "full" }, [
            ui.text("Requesting changes", { size: 11, weight: "semibold", color: "status-warning", grow: 1 }),
            ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: view.Handler(() => ctrl.cancelRequest()) }),
          ])
        : null,
      // Single-line: multiline fields render but take no typing in plugin windows. Enter sends.
      // Built exactly like the add-URL field, the one that takes typing: default variant, never disabled
      // (sendChat ignores input without a PR), inside a shrinkable column in a row, with a stable key.
      ui.row({ px: 10, pt: 10, pb: 8, gap: 6, align: "center", w: "full", minW: 0 }, [
        ui.col({ grow: 1, shrink: true, minW: 0 }, [
          ui.field({
            key: "mf-composer",
            editor,
            placeholder,
            w: "full",
            onSubmit: view.Handler(() => ctrl.sendChat(editor.Text())),
          }),
        ]),
      ]),
      ui.row({ px: 6, pb: 6, gap: 2, align: "center", w: "full" }, [
        ui.button({
          text: `${name}${variant ? `  ${variant}` : ""}  ⌄`,
          size: "small",
          variant: "ghost",
          help: "Choose the reviewer model",
          label: `Reviewer model: ${name}${variant ? ` ${variant}` : ""}`,
          onPress: view.Handler(() => ctrl.openModelPicker()),
        }),
        ui.spacer({ grow: 1 }),
        busy ? ui.text("Queue ↩", { size: 11, color: "text-weaker", noWrap: true, mr: 6 }) : null,
        busy
          ? ui.iconButton({ icon: "stop", variant: "contrast", size: "small", label: "Stop the reviewer", help: "Stop", onPress: view.Handler(() => ctrl.stopChat()) })
          : ui.iconButton({
              icon: "arrow-up",
              variant: "contrast",
              size: "small",
              label: state.requestingChanges ? "Record the change request" : "Send",
              help: state.requestingChanges ? "Record ↩" : "Send ↩",
              disabled: !state.prId || state.sending,
              onPress: view.Handler(() => ctrl.sendChat(editor.Text())),
            }),
      ]),
    ],
  )
}

const INTENT = {
  matches: { text: "matches the ask", color: "status-success" },
  partial: { text: "partly matches the ask", color: "status-warning" },
  diverges: { text: "diverges from the ask", color: "status-danger" },
  unexplained: { text: "unexplained by history", color: "status-warning" },
} as const

function chip(text: string, color: string): UiNode {
  return ui.frame({ fill: "surface-2", radius: 6, px: 7, py: 2 }, [ui.text(text, { size: 11, weight: "medium", color: color as any, noWrap: true })])
}

function section(title: string, body: UiNode): UiNode {
  return ui.col({ gap: 4, w: "full" }, [ui.text(title, { ...LABEL, weight: "semibold" }), body])
}

/** The precomputed explanation for the focused file, with the diff walkthrough synced to the autopilot. */
function briefView(view: View, ctrl: Controller): (UiNode | null)[] {
  const { state } = ctrl
  const path = state.focusedPath
  if (!path) return [ui.text(state.prId ? "Select a file." : "Select a PR to start a review.", { size: 12, color: "text-weak" })]
  const brief = state.briefs[path]
  const p = state.prereview
  const name = path.split("/").pop() ?? path
  if (!brief) {
    return p?.running
      ? [ui.shimmer(`Pre-reviewing ${name}… (${p.done}/${p.total} files briefed)`, { size: 13, color: "text-weak" })]
      : [
          ui.text("No brief for this file yet.", { size: 13, color: "text-weak" }),
          ui.button({ text: "Pre-review this PR", size: "small", variant: "outline", onPress: view.Handler(() => ctrl.runPreReview(false)) }),
        ]
  }
  if (brief.lowTouch) {
    return [
      ui.row({ gap: 6 }, [chip("low touch", "text-weak")]),
      ui.text(brief.lowTouchReason ?? brief.title, { size: 13, color: "text-base", wrap: true }),
      ui.text("Glance at it and move on. The autopilot gives low-touch files a few seconds each.", { size: 12, color: "text-weak", wrap: true }),
    ]
  }
  if (brief.error) {
    return [
      ui.text("The pre-review failed for this file.", { size: 13, weight: "semibold", color: "status-warning" }),
      ui.text(brief.error, { size: 12, mono: true, color: "text-weak", wrap: true }),
      ui.button({ text: "Retry failed files", size: "small", variant: "outline", onPress: view.Handler(() => ctrl.runPreReview(false)) }),
    ]
  }
  const sev = severityOf(brief)!
  const intent = INTENT[brief.intent] ?? INTENT.unexplained
  const stepCount = Math.max(brief.stepCount, ...brief.steps.map((s) => s.index + 1))
  const notes = new Map(brief.steps.map((s) => [s.index, s.note]))
  return [
    ui.row({ gap: 6, wrap: true }, [chip(sev.label, sev.color), chip(intent.text, intent.color)]),
    ui.text(brief.title, { size: 14, weight: "semibold", color: "text-strong", wrap: true }),
    brief.what ? section("What changed", ui.markdown({ source: brief.what, size: 13, w: "full" })) : null,
    brief.why ? section("Why", ui.markdown({ source: brief.why, size: 13, w: "full" })) : null,
    brief.concerns.length
      ? section("Watch for", ui.markdown({ source: brief.concerns.map((c) => `- ${c}`).join("\n"), size: 13, w: "full" }))
      : null,
    stepCount > 0
      ? section(
          "Walkthrough",
          ui.col(
            { gap: 2, w: "full" },
            Array.from({ length: stepCount }, (_, i) => {
              const current = state.ap.path === path && state.ap.step === i
              return ui.row(
                {
                  key: `step-${i}`,
                  w: "full",
                  gap: 8,
                  px: 8,
                  py: 6,
                  radius: 6,
                  align: "start",
                  fill: current ? "surface-2" : undefined,
                  hover: "surface-hover",
                  cursor: "pointer",
                  label: `Step ${i + 1}`,
                  onPress: view.Handler(() => ctrl.jumpStep(i)),
                },
                [
                  ui.text(String(i + 1), { size: 11, mono: true, weight: "semibold", color: current ? "accent" : "text-weaker", w: 16 }),
                  ui.text(notes.get(i) ?? "—", { size: 12, color: current ? "text-strong" : "text-base", wrap: true, grow: 1, shrink: true }),
                ],
              )
            }),
          ),
        )
      : null,
    brief.sessions.length ? ui.text(`Sources: ${brief.sessions.map((s) => s.slice(0, 8)).join(", ")}`, { size: 10, mono: true, color: "text-weaker", wrap: true }) : null,
  ]
}

const SUGGESTIONS = [
  "What could break because of this?",
  "Does this match what the user asked for?",
  "What tests should cover this?",
]

/** Approve / request changes for the focused file, and the GitHub submit once every file has a verdict. */
function verdictBar(view: View, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  if (!state.prId || !state.focusedPath) return null
  const verdict = state.verdicts[state.focusedPath]
  const plan = ctrl.reviewPlan()
  const ready = plan.total > 0 && plan.decided >= plan.total
  if (state.confirmSubmit) {
    return ui.frame({ direction: "col", w: "full", px: 12, py: 10, gap: 6, fill: "bg-weak", border: "border-weak", borderSides: [1, 0, 0, 0] }, [
      ui.text("Finish the review in the right pane →", { size: 12, weight: "semibold", color: "text-base" }),
      ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: view.Handler(() => ctrl.cancelSubmit()) }),
    ])
  }
  const lowTouch = !ctrl.verdictFiles().some((f) => f.path === state.focusedPath)
  return ui.frame({ direction: "col", w: "full", px: 10, pt: 8, pb: 10, gap: 6, fill: "bg-weak", border: "border-weak", borderSides: [1, 0, 0, 0] }, [
    lowTouch
      ? ui.text("Low-touch file: no verdict needed.", { size: 11, color: "text-weaker" })
      : verdict
        ? ui.row({ gap: 6, align: "center", w: "full" }, [
            ui.text(verdict.verdict === "approved" ? "✓ Approved" : "✎ Changes requested", {
              size: 12,
              weight: "semibold",
              color: verdict.verdict === "approved" ? "status-success" : "status-warning",
            }),
            verdict.note ? ui.text(verdict.note, { size: 11, color: "text-weak", truncate: true, grow: 1, shrink: true }) : ui.spacer({ grow: 1 }),
            ui.button({ text: "Undo", size: "small", variant: "ghost", onPress: view.Handler(() => ctrl.clearVerdict()) }),
          ])
        : ui.row({ gap: 6, w: "full" }, [
            ui.button({ text: "✓ Approve", size: "small", variant: "primary", grow: 1, onPress: view.Handler(() => ctrl.approveFile()) }),
            ui.button({ text: "✎ Changes", size: "small", variant: "outline", grow: 1, help: "Request changes on this file", onPress: view.Handler(() => ctrl.requestChanges()) }),
          ]),
    ui.row({ gap: 6, align: "center", w: "full" }, [
      ui.text(
        state.submittedReview?.event === "CONTEXT" || (!state.submittedReview && state.contextComment)
          ? `Context posted ${ago(state.contextComment?.at ?? state.submittedReview!.at)} · ${plan.decided}/${plan.total} decided`
          : state.submittedReview
            ? `Submitted to GitHub ${ago(state.submittedReview.at)} · ${plan.decided}/${plan.total} decided`
            : `${plan.decided}/${plan.total} files decided`,
        { size: 11, color: "text-weaker", grow: 1, truncate: true },
      ),
      ui.button({
        text: "Submit review…",
        size: "small",
        variant: ready ? "contrast" : "ghost",
        disabled: !ready,
        help: !ready
          ? "Give every file a verdict first"
          : plan.self
            ? "Your own PR: approving posts the distilled review context for the next reviewer"
            : "Preview the GitHub review before publishing",
        onPress: view.Handler(() => ctrl.askSubmit()),
      }),
    ]),
  ])
}

/** Brief on top, then the discussion about this file, the composer, and the verdicts. */
function rightPanel(view: View, ctrl: Controller, k: string, v: string): UiNode {
  const { state } = ctrl
  const path = state.focusedPath
  const thread = path ? state.chat.filter((m) => m.path === path) : []
  const brief = path ? state.briefs[path] : undefined
  const canAsk = Boolean(state.prId && path && !state.sending)
  return ui.frame({ direction: "col", w: compact ? 320 : 380, minW: 260, border: "border-weak", borderSides: [0, 0, 0, 1] }, [
    view.Memo(`${k}right-body`, state.confirmSubmit ? `${v}:${ctrl.editor.Version()}` : v, () => ui.col({ grow: 1, w: "full", minH: 0 }, [
    ui.row({ px: 14, py: 10, gap: 8, align: "center" }, [
      ui.text("Brief", { size: 13, weight: "semibold", color: "text-strong" }),
      path ? ui.text(path.split("/").pop() ?? "", { size: 12, mono: true, color: "text-weak", truncate: true, shrink: true }) : null,
      ui.spacer({ grow: 1 }),
      state.chatPending ? ui.loader({ size: 12 }) : null,
    ]),
    state.remoteContext
      ? ui.row({ px: 14, pb: 8, gap: 6, align: "center", w: "full" }, [
          ui.text("⇣", { size: 11, color: "text-interactive" }),
          ui.text(
            `Using @${state.remoteContext.author}'s review context · ${state.remoteContext.sessions} session${state.remoteContext.sessions === 1 ? "" : "s"}, ${state.remoteContext.files} files`,
            { size: 11, color: "text-weak", truncate: true, grow: 1, shrink: true },
          ),
        ])
      : null,
    ui.divider(),
    ui.col({ key: `brief:${path ?? ""}`, scrollY: true, stickBottom: thread.length > 0, grow: 1, px: 14, py: 12, gap: 14 }, [
      ...briefView(view, ctrl),
      thread.length > 0
        ? ui.col({ gap: 14, w: "full", pt: 4 }, [
            ui.row({ gap: 8, align: "center", w: "full" }, [ui.divider({ grow: 1 }), ui.text("Discussion", { ...LABEL }), ui.divider({ grow: 1 })]),
            ...ui.each(thread, (m) => m.id, (m) => `${m.text.length}:${m.pending ?? false}`, (m) => chatMessage(m)),
          ])
        : brief && !brief.lowTouch && !brief.error
          ? ui.row({ gap: 6, wrap: true, w: "full" }, SUGGESTIONS.map((q) =>
              ui.button({ text: q, size: "small", variant: "outline", disabled: !canAsk, onPress: view.Handler(() => ctrl.sendChat(q)) }),
            ))
          : null,
    ]),
    reviewCard(view, ctrl),
    ])),
    // Live (not memoized): the composer field.
    composer(view, ctrl),
  ])
}

/** The GitHub review preview; its summary is typed in the composer below (the preview follows as you type). */
function reviewCard(view: View, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  if (!state.confirmSubmit) return null
  const plan = ctrl.reviewPlan()
  const positive = plan.event === "APPROVE" || plan.event === "CONTEXT"
  const title = {
    APPROVE: "Approve this PR on GitHub?",
    REQUEST_CHANGES: "Request changes on GitHub?",
    CONTEXT: "Approve your own PR?",
    COMMENT: "Post your notes on your own PR?",
  }[plan.event]
  const publish = { APPROVE: "Publish approval", REQUEST_CHANGES: "Publish change request", CONTEXT: "Post context & resolve", COMMENT: "Post comment" }[plan.event]
  const typed = ctrl.editor.Text().trim()
  return ui.frame({ direction: "col", mx: 10, mt: 6, gap: 8, pad: 12, radius: 12, fill: "surface-1", border: positive ? "status-success" : "status-warning" }, [
    ui.text(title, { size: 13, weight: "semibold", color: "text-strong" }),
    plan.event === "CONTEXT"
      ? ui.col({ gap: 6, w: "full" }, [
          ui.text(
            `GitHub doesn't let you approve your own PR. Instead, this posts one long comment on the PR holding everything the reviewer learned: the authoring sessions and prompts, a brief for each file, your verdicts and the Q&A. Then it resolves the comment so it stays collapsed. When another reviewer opens this PR in MeatFirewall, it loads that context before the review starts.${state.contextComment ? " Your earlier context comment gets updated in place." : ""}`,
            { size: 11, color: "text-weak", wrap: true },
          ),
          typed
            ? ui.frame({ w: "full", maxH: 120, fill: "bg-base", radius: 8, pad: 8, scrollY: true }, [
                ui.text(typed, { size: 11, color: "text-base", wrap: true, selectable: true }),
              ])
            : null,
          ui.text("Type below to add a summary for the next reviewer (optional).", { size: 11, color: "text-weak", wrap: true }),
        ])
      : ui.col({ gap: 8, w: "full" }, [
          plan.event === "COMMENT"
            ? ui.text("You can't request changes on your own PR, so your notes get posted as a review comment.", { size: 11, color: "text-weak", wrap: true })
            : null,
          ui.frame({ w: "full", maxH: 180, fill: "bg-base", radius: 8, pad: 8, scrollY: true }, [
            ui.text(plan.body, { size: 11, mono: true, color: "text-base", wrap: true, selectable: true }),
          ]),
          ui.text("Type in the box below to replace the summary (optional). Enter doesn't publish.", { size: 11, color: "text-weak", wrap: true }),
        ]),
    ui.row({ gap: 6, w: "full" }, [
      ui.spacer({ grow: 1 }),
      ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: view.Handler(() => ctrl.cancelSubmit()) }),
      ui.button({
        text: publish,
        size: "small",
        variant: positive ? "primary" : plan.event === "COMMENT" ? "outline" : "danger",
        loading: state.submitting,
        onPress: view.Handler(() => ctrl.submitReview()),
      }),
    ]),
  ])
}

/** First run: pick the reviewer model before anything is briefed. */
function modelSetup(view: View, ctrl: Controller): UiNode {
  const { state } = ctrl
  const models = ctrl.setupModels()
  const chosen = state.setupModel ?? state.defaultModel
  const chosenOpt = chosen ? state.models.find((o) => o.providerID === chosen.providerID && o.id === chosen.id) : undefined
  const variant = chosen?.variant ?? chosenOpt?.defaultVariant ?? chosenOpt?.variants[0]
  const isChosen = (o: { providerID: string; id: string }) => Boolean(chosen && chosen.providerID === o.providerID && chosen.id === o.id)
  return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base", center: true, pad: 24, pt: 40 }, [
    ui.frame({ direction: "col", w: "full", maxW: 560, h: "full", maxH: 680, gap: 12, pad: 20, radius: 14, border: "border-weak", fill: "bg-weak" }, [
      ui.row({ gap: 10, align: "center" }, [
        ui.icon("meatfirewall:logo", { size: 22 }),
        ui.text("Choose the reviewer model", { size: 16, weight: "semibold", color: "text-strong" }),
        ui.spacer({ grow: 1 }),
      ]),
      ui.text(
        "When you open a PR, this model briefs every file (what changed, why, how risky) and answers your questions. Pick one that is good at code review; you can change it later from the composer.",
        { size: 12, color: "text-weak", wrap: true },
      ),
      ui.row({ gap: 6, align: "center", w: "full", minW: 0 }, [
        ui.col({ grow: 1, shrink: true, minW: 0 }, [
          ui.field({ key: "mf-model-filter", editor: ctrl.modelFilter, placeholder: "Filter models…", w: "full" }),
        ]),
      ]),
      state.models.length === 0
        ? ui.col({ grow: 1, center: true }, [ui.loader({ size: 18 })])
        : models.length === 0
          ? ui.col({ grow: 1, center: true }, [ui.text("No model matches.", { size: 12, color: "text-weak" })])
          : ui.virtualList({
              count: models.length,
              estimatedRowHeight: 30,
              version: `${ctrl.modelFilter.Text()}:${chosen?.providerID}:${chosen?.id}:${models.length}`,
              rowKey: (i) => `${models[i].providerID}/${models[i].id}`,
              renderRow: (i) => {
                const o = models[i]
                const sel = isChosen(o)
                const isDefault = state.defaultModel && state.defaultModel.providerID === o.providerID && state.defaultModel.id === o.id
                return ui.row(
                  {
                    w: "full",
                    px: 10,
                    py: 6,
                    gap: 8,
                    radius: 6,
                    align: "center",
                    selected: sel,
                    hover: "surface-hover",
                    cursor: "pointer",
                    label: `${o.name}, ${ctrl.providerName(o.providerID)}`,
                    onPress: view.Handler(() => ctrl.chooseSetupModel({ providerID: o.providerID, id: o.id })),
                  },
                  [
                    ui.text(sel ? "●" : "", { size: 9, color: "accent", w: 10 }),
                    ui.text(o.name, { size: 13, color: sel ? "text-strong" : "text-base", weight: sel ? "semibold" : undefined, truncate: true, shrink: true }),
                    isDefault ? ui.text("default", { size: 10, color: "status-info" }) : null,
                    ui.spacer({ grow: 1 }),
                    o.variants.length ? ui.text(`${o.variants.length} efforts`, { size: 10, color: "text-weaker", noWrap: true }) : null,
                    ui.text(ctrl.providerName(o.providerID), { size: 11, color: "text-weak", truncate: true, maxW: 160 }),
                  ],
                )
              },
              w: "full",
              grow: 1,
            }),
      chosenOpt && chosenOpt.variants.length > 0
        ? ui.row({ gap: 8, align: "center", w: "full" }, [
            ui.text("Effort", { ...LABEL, weight: "semibold" }),
            ui.segmented({
              items: chosenOpt.variants.map((v) => ({ id: v, label: v[0].toUpperCase() + v.slice(1) })),
              value: variant ?? "",
              showLabels: true,
              onChange: view.Handler((ev) => {
                if (ev.value) ctrl.chooseSetupModel({ providerID: chosenOpt.providerID, id: chosenOpt.id, variant: ev.value })
              }),
            }),
          ])
        : null,
      ui.row({ gap: 8, align: "center", w: "full" }, [
        ui.text(chosenOpt ? `${chosenOpt.name} · ${ctrl.providerName(chosenOpt.providerID)}` : "Select a model", {
          size: 12,
          color: "text-weak",
          truncate: true,
          grow: 1,
          shrink: true,
        }),
        state.pickerCancelable ? ui.button({ text: "Cancel", variant: "ghost", onPress: view.Handler(() => ctrl.cancelModelPicker()) }) : null,
        ui.button({ text: state.pickerCancelable ? "Use this model" : "Start reviewing", variant: "primary", disabled: !chosen, onPress: view.Handler(() => ctrl.confirmModel()) }),
      ]),
    ]),
  ])
}

/** Where the review renders: its own window, or a panel inside the main window. */
export interface ReviewHost {
  width: number
  height: number
  /** In a main-window panel: no window controls to clear. */
  inPanel?: boolean
}

let compact = false

export function renderReview(view: View, props: ReviewHost, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  compact = props.width < 1100
  inset = props.inPanel ? 0 : titlebarInset
  const k = props.inPanel ? "p:" : "w:"
  // State changes rebuild the panels; clock ticks rebuild only the autoplay bar (focus and open menus survive).
  const v = `${ctrl.changed.Version()}:${props.width}:${props.height}:${view.dark}:${props.inPanel ?? false}`
  if (state.needsModel) return modelSetup(view, ctrl)
  if (state.prId || state.prs.length > 0 || state.loadingPRs) {
    return ui.frame({ direction: "row", w: "full", h: "full", fill: "bg-base" }, [
      leftPanel(view, ctrl, k, v),
      ui.frame({ direction: "col", grow: 1, minW: 320, h: "full" }, [
        view.Memo(`${k}middle`, v, () => middlePanel(view, ctrl)),
        view.Memo(`${k}bar`, `${v}:${ctrl.ticked.Version()}`, () => autoplayBar(view, ctrl)),
      ]),
      rightPanel(view, ctrl, k, v),
    ])
  }
  return (() => {
    if (!state.prId && state.prs.length === 0 && !state.loadingPRs) {
      return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base", center: true, gap: 12, pad: 32 }, [
        ui.icon("meatfirewall:logo", { size: 40 }),
        ui.text("No pull requests captured yet", { size: 16, weight: "semibold", color: "text-strong" }),
        ui.text(
          "When Claude Code or OpenCode opens a PR with gh pr create, MeatFirewall captures the session history and lists the PR here. You can also add one manually.",
          { size: 13, color: "text-weak", wrap: true, maxW: 460, textAlign: "center" },
        ),
        ui.button({ text: "Add PR by URL", variant: "primary", onPress: view.Handler(() => ctrl.toggleAddInput()) }),
        state.showAddInput
          ? ui.row({ gap: 6, align: "center", w: "full", maxW: 460 }, [
              ui.field({
                key: "mf-add-url-empty",
                editor: ctrl.addUrlEditor,
                placeholder: "https://github.com/owner/repo/pull/123",
                grow: 1,
                onSubmit: view.Handler(() => ctrl.submitAddPR()),
              }),
              ui.button({
                text: "Add",
                variant: "primary",
                loading: state.addingPR,
                onPress: view.Handler(() => ctrl.submitAddPR()),
              }),
            ])
          : null,
        state.error ? ui.text(state.error, { size: 12, color: "status-danger", wrap: true, maxW: 460 }) : null,
      ])
    }
    return null
  })()
}

export function renderSettings(view: View, ctrl: Controller): UiNode | null {
  const { state } = ctrl
  return view.Memo("settings", `${ctrl.changed.Version()}:${state.status ? "ready" : "none"}`, () =>
    ui.col({ pad: 16, gap: 12, w: "full", maxW: 640 }, [
      ui.text("MeatFirewall", { size: 16, weight: "semibold", color: "text-strong" }),
      ui.text("PR review harness with authoring-session context.", { size: 13, color: "text-weak" }),
      state.status
        ? ui.col({ gap: 4 }, [
            ui.text(`Registry: ${state.status.home}`, { size: 12, mono: true }),
            ui.text(
              `Intake: 127.0.0.1:${state.status.intakePort} (${state.status.listening ? "listening" : "owned by another instance"})`,
              { size: 12, mono: true },
            ),
            ui.text(`Captured PRs: ${state.status.prCount}`, { size: 12, mono: true }),
          ])
        : ui.text("Server plugin not reachable. Is the meatfirewall plugin loaded in opencode.json?", {
            size: 12,
            color: "status-warning",
            wrap: true,
          }),
      ui.button({ text: "Refresh status", size: "small", variant: "outline", onPress: view.Handler(() => ctrl.loadStatus()) }),
      ui.divider(),
      ui.text("Hook setup", { size: 13, weight: "semibold" }),
      ui.markdown({
        source: [
          "**Claude Code** — run `bun run install-claude-hook` in the MeatFirewall repo (merges PostToolUse + SessionStart hooks into `~/.claude/settings.json`).",
          "**OpenCode** — add the plugin to `opencode.json`: `\"plugins\": [\"meatfirewall\"]`. PRs opened by OpenCode's own bash tool are captured in-process.",
          "**Antigravity** — run `bun run install-antigravity-hook` (installs a hooks-only Antigravity plugin via `agy plugin install`). Subagent conversations are attached to their parent automatically.",
          "All adapters watch for `gh pr create` and attach the session transcript to the PR.",
        ].join("\n\n"),
        size: 12,
      }),
    ]),
  )
}