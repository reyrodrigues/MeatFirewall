import { NoticeBanner } from "../../components"

export interface HeadMovedNoticeProps {
  changedFiles: ReadonlyArray<string>
  newHeadSha?: string | null
}

/**
 * Shown when publishing was stopped because new commits were pushed to the PR (§5.4).
 */
export function HeadMovedNotice({ changedFiles, newHeadSha }: HeadMovedNoticeProps) {
  return (
    <NoticeBanner variant="warn" title="New commits were pushed — nothing was published.">
      <div>
        The PR head moved{newHeadSha ? ` to ${newHeadSha.slice(0, 7)}` : ""}. MeatFirewall refreshed the PR so you can review what changed before publishing.
      </div>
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
