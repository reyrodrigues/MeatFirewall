import { useRef } from "react"
import type { FileRow } from "@meatfirewall/shared"
import { Brick } from "../../components"
import { isVerdictStale } from "./readiness"

/** One brick for each file that needs a look. Laid when the file is decided, never before. */
type BrickState = "open" | "approved" | "changes" | "stale"

/** Past this many, bricks would be specks. */
export const MAX_BRICKS = 40

const brickOf = (file: FileRow): BrickState => (!file.verdict ? "open" : isVerdictStale(file) ? "stale" : file.verdict.verdict)

function Laid({ state }: { state: BrickState }) {
  // Only a brick laid while someone watches drops in, not a wall that was there on arrival.
  const seen = useRef({ state, changed: false })
  if (seen.current.state !== state) seen.current = { state, changed: true }
  const fresh = seen.current.changed && state !== "open"
  return <Brick key={state} state={state} fresh={fresh} />
}

/** Decoration: the line above it says the same in words. */
export function BrickWall({ prId, files }: { prId: string; files: ReadonlyArray<FileRow> }) {
  if (!files.length) return null
  if (files.length > MAX_BRICKS) {
    const done = files.filter((f) => f.verdict && !isVerdictStale(f)).length
    return (
      <div className="mf-wall-bar" aria-hidden="true">
        <span style={{ transform: `scaleX(${done / files.length})` }} />
      </div>
    )
  }
  return (
    <div className="mf-wall" aria-hidden="true">
      {files.map((f) => (
        <Laid key={`${prId}\0${f.path}`} state={brickOf(f)} />
      ))}
    </div>
  )
}
