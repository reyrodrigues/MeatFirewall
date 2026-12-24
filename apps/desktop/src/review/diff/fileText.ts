import { diffLines, type DiffLine } from "@meatfirewall/shared"
import { useCallback, useMemo, useRef, useState } from "react"
import { useCore } from "../../bridge"
import { linesOf } from "./context"

/** The whole file on screen, read once something asks for it. */
export interface FileText {
  diff: readonly DiffLine[]
  /** Null until it is there. */
  lines: readonly string[] | null
  loading: boolean
  /** Why it cannot be shown. */
  problem: string | null
  load(): void
}

type Read = { key: string } & Pick<FileText, "lines" | "loading" | "problem">

/** Undefined for a file whose diff is all there is of it. */
export function useFileText({
  prId,
  path,
  headSha,
  diff,
}: {
  prId: string | null
  path: string
  headSha: string | undefined
  diff: string | null
}): FileText | undefined {
  const core = useCore()
  const rows = useMemo(() => (diff ? diffLines(diff) : null), [diff])
  const key = JSON.stringify([prId, path, headSha])
  const [read, setRead] = useState<Read | null>(null)
  // Of another file, commit or diff.
  const now = read?.key === key ? read : null
  const asked = useRef<{ key: string; rows: unknown } | null>(null)
  const load = useCallback(() => {
    if (!prId || !headSha || !rows || (asked.current?.key === key && asked.current.rows === rows)) return
    asked.current = { key, rows }
    const mine = asked.current
    setRead({ key, lines: null, loading: true, problem: null })
    const settle = (r: Pick<Read, "lines" | "problem">) => {
      if (asked.current !== mine) return
      // After a failure the next press tries again.
      if (!r.lines) asked.current = null
      setRead({ key, loading: false, ...r })
    }
    core.call("files.text", { prId, path, headSha }).then(
      ({ text }) => {
        if (text === null) return settle({ lines: null, problem: "This file is binary or too large to show." })
        const lines = linesOf(text, rows)
        settle({ lines, problem: lines ? null : "The file has changed since this diff. Refresh the pull request." })
      },
      () => settle({ lines: null, problem: "The file could not be read. Try again." }),
    )
  }, [core, prId, path, headSha, rows, key])
  const lines = useMemo(() => (now?.lines && rows && linesOf(now.lines.join("\n"), rows) ? now.lines : null), [now?.lines, rows])
  const [loading, problem] = [now?.loading ?? false, now?.problem ?? null]
  return useMemo(
    () => (headSha && rows ? { diff: rows, lines, loading, problem, load } : undefined),
    [headSha, rows, lines, loading, problem, load],
  )
}
