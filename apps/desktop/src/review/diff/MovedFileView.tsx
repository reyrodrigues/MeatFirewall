import { Pill } from "../../components"

export interface MovedFileViewProps {
  oldPath: string
  newPath: string
}

/** Clean display for pure file moves (§7.2): `oldPath → newPath` in place of a diff. */
export function MovedFileView({ oldPath, newPath }: MovedFileViewProps) {
  return (
    <div className="mf-moved-view" data-testid="moved-file-view">
      <div className="mf-moved-card">
        <Pill
          variant="neutral"
          icon={
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M5 12h14M13 5l7 7-7 7" />
            </svg>
          }
        >
          Moved without changes
        </Pill>
        <div className="mf-moved-paths" aria-label={`Moved from ${oldPath} to ${newPath}`}>
          <span className="mf-moved-paths__old">{oldPath}</span>
          <span className="mf-moved-paths__arrow" aria-hidden="true">
            →
          </span>
          <span className="mf-moved-paths__new">{newPath}</span>
        </div>
        <p className="mf-moved-note">
          This file was renamed with 100% similarity and no line changes. No diff or AI brief is required.
        </p>
      </div>
    </div>
  )
}
