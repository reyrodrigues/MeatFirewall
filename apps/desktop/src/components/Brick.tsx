/** Two layers of the ground beef in the logo. */
const SHAPE = "M1 3a2 1.5 0 0 1 4 0a2 1.5 0 0 1 4 0a2 1.5 0 0 1 4 0a2 1.5 0 0 1 4 0v4a2 1.5 0 0 1 -4 0a2 1.5 0 0 1 -4 0a2 1.5 0 0 1 -4 0a2 1.5 0 0 1 -4 0z"

/** One brick of the wall. Decoration: words beside it must say the same. `fresh` drops it into place. */
export function Brick({ state, fresh = false }: { state: "open" | "approved" | "changes" | "stale"; fresh?: boolean }) {
  return (
    <svg className="mf-brick" data-state={state} data-fresh={fresh ? "" : undefined} viewBox="0 0 18 10" aria-hidden="true">
      <path d={SHAPE} />
    </svg>
  )
}
