// MeatFirewall GUI entry: contributions + the review window.
import plugin from "@opencode/plugin"
import { createController } from "./state.ts"
import { renderReview, renderSettings, setOpenExternal, setPlatform } from "./views.ts"

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Windows = ctx.GetService("Windows")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const Layout = ctx.GetService("Layout")
  const Sessions = ctx.GetService("Sessions")

  setOpenExternal((url) => System.OpenExternal(url))
  setPlatform(ctx.GetService("App").Platform)
  const ctrl = createController(ctx)

  // Bring it to the front explicitly: an auxiliary window that isn't the key window shows focus but gets no keystrokes.
  const openWindow = () => {
    Windows.Open("review")
    Windows.Focus("review")
  }

  /** Inside the main window, as a wide side panel; needs a session to hang the panel on. */
  const openPanel = (): boolean => {
    if (!Sessions.Routed()) return false
    try {
      Layout.OpenPanel("review", { mode: "select" })
      return true
    } catch {
      return false
    }
  }

  /** A macOS full-screen main window fills its display: an auxiliary window would open on its own, stuck. */
  const parentIsFullscreen = (): boolean => {
    const b = Windows.ParentBounds()
    if (!b) return false
    return Windows.Displays().some(
      (d) => b.x >= d.x - 2 && b.y >= d.y - 2 && b.width >= d.width - 2 && b.height >= d.height - 40,
    )
  }

  // A separate window; the in-window panel only when the main window is full screen.
  const openReview = () => {
    if (parentIsFullscreen() && openPanel()) return
    openWindow()
  }

  ctx.AddCommand({
    id: "open",
    title: "MeatFirewall: Open PR review",
    description: "Files, focused diff, and a history-aware reviewer chat",
    keywords: "pr review diff meatfirewall",
    bind: "mod+shift+m",
    slash: { name: "meatfirewall" },
    run: openReview,
  })

  ctx.AddCommand({
    id: "open-panel",
    title: "MeatFirewall: Open PR review in this window",
    keywords: "pr review panel fullscreen meatfirewall",
    run: () => {
      if (openPanel()) return
      Toast.Show({ title: "Open a session first", description: "The review panel sits beside a session. Opening a separate window instead." })
      openWindow()
    },
  })

  ctx.AddCommand({
    id: "open-window",
    title: "MeatFirewall: Open PR review in a separate window",
    keywords: "pr review window meatfirewall",
    run: openWindow,
  })

  ctx.AddCommand({
    id: "autopilot",
    title: "MeatFirewall: Play / pause the review autopilot",
    keywords: "autopilot play pause review",
    run: () => ctrl.togglePlay(),
  })

  ctx.AddCommand({
    id: "autopilot-skip",
    title: "MeatFirewall: Skip to the next file",
    keywords: "autopilot skip next",
    run: () => ctrl.skipFile(),
  })

  ctx.AddCommand({
    id: "autopilot-prev",
    title: "MeatFirewall: Back to the previous file",
    keywords: "autopilot previous back",
    run: () => ctrl.prevFile(),
  })

  ctx.AddCommand({
    id: "prereview",
    title: "MeatFirewall: Re-brief every file",
    keywords: "pre-review brief severity",
    run: () => ctrl.runPreReview(true),
  })

  ctx.AddCommand({
    id: "add",
    title: "MeatFirewall: Add PR by URL",
    keywords: "pr review add github",
    run: () => {
      openReview()
      if (!ctrl.state.showAddInput) ctrl.toggleAddInput()
    },
  })

  ctx.AddTitlebarItem({
    id: "review",
    alwaysInTitlebar: true,
    show: () => ({ label: "Review", icon: "meatfirewall:logo", title: "Open MeatFirewall PR review" }),
    run: openReview,
  })

  ctx.AddWindow({
    id: "review",
    title: "MeatFirewall — PR Review",
    width: 1280,
    height: 820,
    minWidth: 940,
    minHeight: 560,
    render: (view, props) => renderReview(view, props, ctrl),
  })

  ctx.AddPanel({
    id: "review",
    title: "PR Review",
    description: "Files, diff, and a history-aware reviewer",
    icon: "meatfirewall:logo",
    wide: true,
    width: 1180,
    render: (view, props) => renderReview(view, { width: props.width, height: props.height, inPanel: true }, ctrl),
  })

  ctx.AddSettingsPage({
    id: "meatfirewall",
    title: "MeatFirewall",
    description: "PR review harness with authoring-session context",
    render: (view) => renderSettings(view, ctrl),
  })

  // Live updates from the server plugin.
  let firstEvent = true
  Server.OnEvent("rpc.meatfirewall").Connect((ev) => {
    if (ev.type.endsWith("prsChanged")) {
      const known = new Set(ctrl.state.prs.map((p) => p.id))
      const announce = !firstEvent
      firstEvent = false
      ctrl.loadPRs()
      if (announce) {
        task.spawn(async () => {
          await task.wait(1.5)
          for (const p of ctrl.state.prs) {
            if (known.has(p.id)) continue
            Toast.Show({
              title: "PR captured",
              description: `${p.repo}#${p.number}${p.title ? ` — ${p.title}` : ""}`,
              actions: [
                {
                  label: "Review",
                  run: () => {
                    ctrl.selectPR(p.id)
                    openReview()
                  },
                },
              ],
            })
          }
        })
      }
    } else if (ev.type.endsWith("prereviewUpdated")) {
      const prId = (ev.data as { prId?: string } | undefined)?.prId
      if (prId) ctrl.refreshPreReview(prId)
    } else if (ev.type.endsWith("chatUpdated")) {
      const prId = (ev.data as { prId?: string } | undefined)?.prId
      if (!prId || prId === ctrl.state.prId) ctrl.refreshChat()
    }
  })

  ctrl.loadPRs()
  ctrl.loadStatus()
  ctrl.loadModels()
})