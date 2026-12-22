import { useCallback, useEffect, useRef, useState } from "react"
import { toAppError, type AppError, type Output } from "@meatfirewall/shared"
import { useCore, useQuery } from "../bridge/index.tsx"

export type CodeHostState = "checking" | "connected" | "signed-out" | "missing" | "unknown"

/**
 * Whether pull requests can be read: GitHub, through its command line tool (`gh`).
 * `covered`: the setup is on top. What it found is read again once it closes.
 */
export function useCodeHost(covered = false) {
  const client = useCore()
  const query = useQuery("tools.status", {})
  const [fresh, setFresh] = useState<Output<"tools.status"> | null>(null)
  const [checking, setChecking] = useState(false)
  const [failure, setFailure] = useState<AppError | null>(null)

  const recheck = useCallback(async () => {
    setChecking(true)
    setFailure(null)
    try {
      setFresh(await client.call("tools.status", { recheck: true }))
    } catch (err) {
      setFailure(toAppError(err))
    } finally {
      setChecking(false)
    }
  }, [client])

  const { refetch } = query
  const wasCovered = useRef(covered)
  useEffect(() => {
    if (wasCovered.current && !covered) {
      setFresh(null)
      void refetch()
    }
    wasCovered.current = covered
  }, [covered, refetch])

  const data = fresh ?? query.data
  const gh = data?.tools.find((t) => t.name === "gh")
  const login = data?.ghLogin ?? null
  const error = failure ?? (data ? null : query.error)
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
