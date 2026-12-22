import { useEffect, useRef } from "react"
import { useToolsStatus } from "../bridge/hooks.ts"

export type CodeHostState = "checking" | "connected" | "signed-out" | "missing" | "unknown"

/**
 * Whether pull requests can be read: GitHub, through its command line tool (`gh`).
 * `covered`: the setup is on top. What it found is read again once it closes.
 */
export function useCodeHost(covered = false) {
  const { data, error, rechecking: checking, recheck, refetch } = useToolsStatus()

  const wasCovered = useRef(covered)
  useEffect(() => {
    if (wasCovered.current && !covered) {
      void refetch()
    }
    wasCovered.current = covered
  }, [covered, refetch])

  const gh = data?.tools.find((t) => t.name === "gh")
  const login = data?.ghLogin ?? null
  const state: CodeHostState = !data ? (error ? "unknown" : "checking") : login ? "connected" : gh?.path ? "signed-out" : "missing"

  // Installing and signing in happen in a terminal: look again when the person comes back from it.
  useEffect(() => {
    if (covered || (state !== "signed-out" && state !== "missing")) return
    const onFocus = () => void recheck()
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [covered, state, recheck])

  return { state, login, error, checking, recheck }
}
