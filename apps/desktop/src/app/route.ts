/** The settings route: `#/settings` or `#/settings/<section>`. */
import { useCallback, useEffect, useState } from "react"

export interface SettingsRoute {
  section: string
}

export function parseRoute(hash: string): SettingsRoute | null {
  const match = /^#\/settings(?:\/([a-z-]+))?$/.exec(hash)
  return match ? { section: match[1] ?? "general" } : null
}

export function useSettingsRoute() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash))
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(window.location.hash))
    window.addEventListener("hashchange", onChange)
    return () => window.removeEventListener("hashchange", onChange)
  }, [])
  const open = useCallback((section = "general") => {
    window.history.replaceState(null, "", `#/settings/${section}`)
    setRoute({ section })
  }, [])
  const close = useCallback(() => {
    window.history.replaceState(null, "", window.location.pathname + window.location.search)
    setRoute(null)
  }, [])
  return { route, open, close }
}
