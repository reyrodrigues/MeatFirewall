export interface MovedFileViewProps {
  oldPath: string
  newPath: string
}

/** Clean display for pure file moves (§7.2): `oldPath → newPath` in place of a diff. */
export function MovedFileView({ oldPath, newPath }: MovedFileViewProps) {
  return (
    <div className="mf-moved-view" data-testid="moved-file-view">
      <div className="mf-moved-card">
        <h3 className="mf-empty__title">Moved without changes</h3>
        <div className="mf-moved-paths" aria-label={`Moved from ${oldPath} to ${newPath}`}>
          <span className="mf-moved-paths__old">{oldPath}</span>
          <span className="mf-moved-paths__arrow" aria-hidden="true">
            →
          </span>
          <span className="mf-moved-paths__new">{newPath}</span>
        </div>
      </div>
    </div>
  )
}
