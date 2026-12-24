import { NoticeBanner } from "../../components"

export interface HeadMovedNoticeProps {
  changedFiles: ReadonlyArray<string>
  newHeadSha?: string | null
  /** There was nothing to compare with, so the list may be incomplete. */
  unknownFiles?: boolean
}

/**
 * Shown when publishing was stopped because new commits were pushed to the PR (§5.4).
 */
export function HeadMovedNotice({ changedFiles, newHeadSha, unknownFiles = false }: HeadMovedNoticeProps) {
  return (
    <NoticeBanner variant="warn" title="Nothing was published: new commits arrived">
      <div>
        The pull request is now{" "}
        {newHeadSha ? (
          <>
            at <code className="mono">{newHeadSha.slice(0, 7)}</code>
          </>
        ) : (
          "at a newer commit"
        )}
        . Read what changed, then publish.
      </div>
      {unknownFiles && <div style={{ marginTop: 6 }}>MeatFirewall can't tell which files changed: check them all.</div>}
      {changedFiles.length > 0 && (
        <ul className="mf-list-compact" style={{ marginTop: 6 }}>
          {changedFiles.map((path) => (
            <li key={path} className="mono">
              {path}
            </li>
          ))}
        </ul>
      )}
    </NoticeBanner>
  )
}
