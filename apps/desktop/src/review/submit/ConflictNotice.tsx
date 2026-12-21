import { useEffect, useRef } from "react"
import { NoticeBanner } from "../../components"

export interface Conflict {
  message: string
  changes: string[]
  /** Text that is in the comment now and was not before. */
  added?: string
}

/** Why nothing was published, and what is different now. */
export function ConflictNotice({ message, changes, added }: Conflict) {
  const ref = useRef<HTMLDivElement>(null)
  // The dialog may be scrolled far from where this appears.
  useEffect(() => ref.current?.scrollIntoView?.({ block: "nearest" }), [message, changes])
  return (
    <div ref={ref} data-testid="publish-conflict" role="alert">
      <NoticeBanner variant="warn" title="Nothing was published">
        <div>{message}</div>
        {changes.length > 0 && (
          <ul className="mf-list-compact" style={{ marginTop: 6 }}>
            {changes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        {added && (
          <>
            <div style={{ marginTop: 6 }}>New in this version:</div>
            <pre className="mf-preview-box mf-preview-box--added">{added}</pre>
          </>
        )}
      </NoticeBanner>
    </div>
  )
}
