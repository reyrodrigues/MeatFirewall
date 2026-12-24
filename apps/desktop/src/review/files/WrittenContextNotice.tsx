import { useState } from "react"
import type { PRView } from "@meatfirewall/shared"
import { Button, Modal, NoticeBanner } from "../../components"

type Written = NonNullable<PRView["writtenContext"]>

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function List({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null
  return (
    <section>
      <h3>{title}</h3>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </section>
  )
}

/** For a pull request that came without context: what the reviewer model worked out in its place. */
export function WrittenContextNotice({
  context,
  described = false,
  fromAuthor = false,
}: {
  context: Written
  /** The pull request has a description. */ described?: boolean
  /** It came with what the author uploaded. */ fromAuthor?: boolean
}) {
  const [open, setOpen] = useState(false)
  const read = [...(described ? ["the description"] : []), ...(context.commits > 0 ? [count(context.commits, "commit", "commits")] : [])]
  const from = read.length ? `${read.join(", ")} and the diff` : "the diff"
  const whose = context.sharedBy ? `@${context.sharedBy}'s` : "Your"
  const doubts = context.unsupported.length
  return (
    <>
      <NoticeBanner
        variant="info"
        className="mf-left-banner mf-left-banner--inline"
        title={fromAuthor ? "No agent session to go by" : "No context from the author"}
      >
        {whose} model worked it out from {from}.{doubts > 0 && ` ${count(doubts, "claim does", "claims do")} not match the diff.`}
        <Button size="sm" className="mf-written-open" onClick={() => setOpen(true)} aria-haspopup="dialog">
          Read it
        </Button>
      </NoticeBanner>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        size="wide"
        title="What this pull request is for"
        description={`Worked out by ${context.model} from ${from}. ${fromAuthor ? "The author uploaded it." : "The author has not confirmed it."}`}
      >
        <div className="mf-written">
          <p>{context.summary}</p>
          <List title="Claimed, but the diff says otherwise" items={context.unsupported} />
          <List title="In the diff, but not mentioned" items={context.unannounced} />
          <List title="Questions for the author" items={context.questions} />
          {context.goals.length > 0 && (
            <section>
              <h3>Goals</h3>
              <ul>
                {context.goals.map((g, i) => (
                  <li key={i}>
                    {g.text}{" "}
                    <span className="mf-written-from">
                      {g.stated ? "Stated in" : "Guessed from"} {g.from}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </Modal>
    </>
  )
}
