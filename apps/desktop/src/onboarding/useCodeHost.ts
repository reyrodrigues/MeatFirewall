import { useEffect, useRef } from "react"
import { useToolsStatus } from "../bridge/hooks.ts"

export type CodeHostState = "checking" | "connected" | "signed-out" | "missing" | "unknown"

/**
 * Whether pull requests can be read: from GitHub, from GitLab or from both, through their command line tools.
 * One is enough. `covered`: the setup is on top. What it found is read again once it closes.
 * `each`: keep looking until both are connected, where the person sets up either.
 */
export function useCodeHost(covered = false, each = false) {
  const { data, error, rechecking: checking, recheck, refetch } = useToolsStatus()

  const wasCovered = useRef(covered)
  useEffect(() => {
    if (wasCovered.current && !covered) {
      void refetch()
    }
    wasCovered.current = covered
  }, [covered, refetch])

  const stateOf = (tool: "gh" | "glab", signedIn: boolean): CodeHostState => {
    if (!data) return error ? "unknown" : "checking"
    return signedIn ? "connected" : data.tools.find((t) => t.name === tool)?.path ? "signed-out" : "missing"
  }
  const login = data?.ghLogin ?? null
  const signedIn = (data?.gitlabLogins ?? []).filter((l) => l.login)
  const github = { state: stateOf("gh", Boolean(login)), logins: login ? [`@${login}`] : [] }
  const gitlab = {
    state: stateOf("glab", signedIn.length > 0),
    // The host is only worth saying when it is not the usual one.
    logins: signedIn.map((l) => (l.host === "gitlab.com" ? `@${l.login}` : `@${l.login} on ${l.host}`)),
  }
  const states = [github.state, gitlab.state]
  const state = (["connected", "signed-out"] as const).find((s) => states.includes(s)) ?? github.state

  // Installing and signing in happen in a terminal: look again when the person comes back from it.
  const looks = each ? states.some((s) => s === "signed-out" || s === "missing") : state === "signed-out" || state === "missing"
  useEffect(() => {
    if (covered || !looks) return
    const onFocus = () => void recheck()
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [covered, looks, recheck])

  const accounts = [
    ...github.logins.map((l) => `GitHub as ${l}`),
    ...(gitlab.logins.length ? [`GitLab as ${gitlab.logins.join(" and ")}`] : []),
  ]
  return { state, github, gitlab, accounts, error, checking, recheck }
}
