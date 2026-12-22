import { useRef } from "react"
import type { FileRow } from "@meatfirewall/shared"
import { isVerdictStale } from "./readiness"

/** One brick for each file that needs a look. Laid when the file is decided, never before. */
type Brick = "open" | "approved" | "changes" | "stale"

/** Past this many, bricks would be specks. */
export const MAX_BRICKS = 40

const brickOf = (file: FileRow): Brick => (!file.verdict ? "open" : isVerdictStale(file) ? "stale" : file.verdict.verdict)

/** Two layers of the ground beef in the logo. */
const SHAPE = "M1 3a2 1.5 0 0 1 4 0a2 1.5 0 0 1 4 0a2 1.5 0 0 1 4 0a2 1.5 0 0 1 4 0v4a2 1.5 0 0 1 -4 0a2 1.5 0 0 1 -4 0a2 1.5 0 0 1 -4 0a2 1.5 0 0 1 -4 0z"

function Laid({ state }: { state: Brick }) {
  // Only a brick laid while someone watches drops in, not a wall that was there on arrival.
  const seen = useRef({ state, changed: false })
  if (seen.current.state !== state) seen.current = { state, changed: true }
  const fresh = seen.current.changed && state !== "open"
  return (
    <svg key={state} className="mf-brick" data-state={state} data-fresh={fresh ? "" : undefined} viewBox="0 0 18 10">
      <path d={SHAPE} />
    </svg>
  )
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
