import { lineName, type SubmitPlan } from "@meatfirewall/shared"

/** The comments on lines that go out, word for word. */
export function CommentsSection({
  comments,
  elsewhere,
}: {
  comments: SubmitPlan["comments"]
  /** Said of a comment that cannot be put on its line. */
  elsewhere: string
}) {
  if (!comments.length) return null
  return (
    <section className="mf-submit-section" aria-label="Comments on lines">
      <div className="mf-submit-section__head">
        <span>Comments on lines ({comments.length})</span>
      </div>
      {comments.map((c) => (
        <div key={c.id} className="mf-change-item">
          <span className="mf-change-item__path mf-change-item__path--comment">
            {c.path}, {lineName({ ...c, ...(c.about ? { startLine: undefined, ...c.about } : {}) })}
          </span>
          <span className="mf-change-item__note">{c.body}</span>
          {c.about && <span className="mf-submit-section__desc">Outside the diff, so it goes on line {c.line}, the nearest in it.</span>}
          {!c.placed && <span className="mf-submit-section__desc">{elsewhere}</span>}
        </div>
      ))}
    </section>
  )
}
