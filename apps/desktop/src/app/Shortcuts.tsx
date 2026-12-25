/** Every key in one place, opened with ? or from the search. */
import { Kbd, Modal } from "../components/index.ts"
import { isWindows } from "../platform.ts"

type Keys = [what: string, ...keys: string[]][]

const DIFF: Keys = [
  ["Down, up a line", "j", "k"],
  ["Five lines down", "5j"],
  ["Half a screen down, up", "⌃d", "⌃u"],
  ["Next, previous change", "]c", "[c"],
  ["Comment on this line, or on the lines selected", "a"],
  ["Next, previous comment", "]a", "[a"],
  ["Select lines, stop", "V", "Esc"],
  ["Open this line, this file on GitHub or GitLab", "o", "O"],
  ["Show more lines around this change", "e"],
  ["Show the whole file, or the diff", "f"],
  ["First, last line", "gg", "G"],
  ["Line 42", "42G"],
  ["Left, right", "h", "l"],
]
const review = (chat: boolean, autopilot: boolean): Keys => [
  ["Next file to review, previous file", "J", "K"],
  ["Next, previous chunk", "]]", "[["],
  ["Mark this chunk reviewed, go to the next", "r"],
  ["Next, previous step of the brief", "n", "N"],
  ["After the last step: approve, open the next file", "n"],
  ...(autopilot ? ([["Start or pause autopilot", "Space", "p"]] satisfies Keys) : []),
  ["Show the brief, the comments, the chat", "b", "c", "t"],
  ...(chat
    ? ([
        ["Ask about this file", "T", "i"],
        ["Talk, while you hold it", "v"],
        ["Send what you just said", "Enter"],
      ] satisfies Keys)
    : []),
  ["Back to the diff from a text field", "Esc"],
  ["Search files, text and actions", "/", ":"],
  ["This list", "?"],
]
const always = (own: boolean): Keys => [
  ["Search", "⌘K"],
  ["Filter the files", "⌘F"],
  ["Review a pull request by its link", "⌘N"],
  ["Back to where you were", "⌘["],
  ["Hide or show the files, the brief", "⌘B", "⇧⌘B"],
  [own ? "Looks good" : "Approve this file", "⇧⌘A"],
  [own ? "Flag this file" : "Request changes", "⇧⌘M"],
  ["Settings", "⌘,"],
  ["Bigger, smaller, normal size", "⌘+", "⌘−", "⌘0"],
]

function Group({ title, keys }: { title: string; keys: Keys }) {
  return (
    <section>
      <h3>{title}</h3>
      <dl>
        {keys.map(([what, ...pressed]) => (
          <div key={what}>
            <dt>{what}</dt>
            <dd>
              <Kbd keys={pressed} />
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export function Shortcuts({
  open,
  letters,
  own,
  chat,
  autopilot,
  onClose,
}: {
  open: boolean
  chat: boolean
  autopilot: boolean
  letters: boolean
  own: boolean
  onClose(): void
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="wide"
      title="Keyboard shortcuts"
      description={
        letters
          ? `The keys without ${isWindows ? "Ctrl" : "⌘"} can be turned off in Settings, under General.`
          : "More keys, after vim, can be turned on in Settings, under General."
      }
    >
      <div className="app-keys">
        {letters && <Group title="In the diff" keys={DIFF} />}
        {letters && <Group title="Around the review" keys={review(chat, autopilot)} />}
        <Group title="Anywhere" keys={always(own)} />
      </div>
    </Modal>
  )
}
