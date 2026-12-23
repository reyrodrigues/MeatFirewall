/** Wires a tablist the way WAI-ARIA describes it: one tab stop, arrows, Home and End. */
export function wireTabs(tabs: HTMLElement[], onSelect: (tab: HTMLElement) => void) {
  function select(tab: HTMLElement) {
    for (const t of tabs) {
      const active = t === tab
      t.classList.toggle("is-active", active)
      t.setAttribute("aria-selected", String(active))
      t.tabIndex = active ? 0 : -1
    }
    onSelect(tab)
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(tab))
    tab.addEventListener("keydown", (e) => {
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key]
      if (to === undefined) return
      e.preventDefault()
      const next = tabs[(to + tabs.length) % tabs.length]
      next.focus()
      next.scrollIntoView({ block: "nearest", inline: "nearest" })
      select(next)
    })
  })
  return select
}
