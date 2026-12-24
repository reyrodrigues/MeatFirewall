/**
 * Verdicts and publishing by voice. It presses the same buttons a hand would, so whatever keeps
 * those from working (a diff still loading, a stale plan) holds here too. Verdicts, publishing and
 * confirming require holding the push-to-talk key (V) so room audio cannot decide or publish;
 * hands-free remains available for navigation and cancelling.
 */
import { useEffect, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import { Button } from "../components/index.ts"
import type { TextFieldHandle } from "../review/chat/index.ts"
import { parseAct } from "../voice/verdicts.ts"

type Target = "approve" | "changes" | "clear" | "save-note" | "cancel-note" | "open-submit" | "publish"
interface Ask {
  press: Target
  question: string
  yes: string
  where: string
}

const ASK_MS = 10_000

const button = (target: Target) => document.querySelector<HTMLButtonElement>(`button[data-voice="${target}"]:not(:disabled)`)

function scroll(box: Element | null | undefined, by: 1 | -1): void {
  box?.scrollBy({ top: by * box.clientHeight * 0.8 })
}

export interface SpokenReviewOptions {
  path: string | null
  /** The person wrote this PR: they check files and upload context, and approve nothing. */
  own: boolean
  /** Changes with the PR, file and diff on screen: a question about one is void for the next. */
  where: string
  noteOpen: boolean
  submitOpen: boolean
  note: RefObject<TextFieldHandle | null>
  /** Brings a pane on screen, where the window does not show all of them. */
  onShow(pane: "files" | "diff"): void
  onCloseSubmit(): void
}

export function useSpokenReview({ path, own, where, noteOpen, submitOpen, note, onShow, onCloseSubmit }: SpokenReviewOptions) {
  const [ask, setAsk] = useState<Ask | null>(null)
  /** What was opened by voice can be finished by voice. What a hand opened closes the microphone. */
  const [opened, setOpened] = useState<"note" | "submit" | null>(null)
  const mode = opened === "note" && noteOpen ? "note" : opened === "submit" && submitOpen ? "submit" : null
  const place = `${where}\u0000${mode}`
  const asking = ask?.where === place ? ask : null

  useEffect(() => {
    if ((opened === "note" && !noteOpen) || (opened === "submit" && !submitOpen)) setOpened(null)
  }, [opened, noteOpen, submitOpen])
  useEffect(() => {
    if (!ask) return
    const timer = setTimeout(() => setAsk(null), ASK_MS)
    return () => clearTimeout(timer)
  }, [ask])

  const confirm = () => {
    if (!asking) return
    setAsk(null)
    button(asking.press)?.click()
  }
  const cancel = () => {
    if (asking) return setAsk(null)
    if (mode === "note") button("cancel-note")?.click()
    if (mode === "submit") onCloseSubmit()
  }

  /** Null when the words are for someone else. Otherwise done, with something to show if any. */
  const hear = (text: string, byKey = false): string | null => {
    const act = parseAct(text)
    if (act === "confirm") {
      if (!asking) return "Nothing to confirm."
      if (!byKey) return "Hold V and say “confirm” to go ahead."
      confirm()
      return ""
    }
    if (act === "cancel" && (asking || mode)) {
      cancel()
      return ""
    }
    // Anything else that is an instruction takes the question back; talk leaves it standing.
    if (act && asking) setAsk(null)

    if (mode === "note") {
      if (act === "save") {
        if (!byKey) return "Hold V and say “save” to save the note."
        const save = button("save-note")
        save?.click()
        return save ? "" : own ? "Say what they should look at first." : "Say what needs to change first."
      }
      if (act === "erase") note.current?.clear()
      else note.current?.insert(text)
      return ""
    }
    if (mode === "submit") {
      if (act === "down" || act === "up") {
        // In a low window the whole card scrolls, not its middle.
        const card = document.querySelector(".mf-modal-backdrop > .mf-card")
        scroll(card && card.scrollHeight > card.clientHeight + 1 ? card : card?.querySelector(".mf-card__body"), act === "down" ? 1 : -1)
      } else if (act === "publish") {
        if (!byKey) return `Hold V and say “${own ? "upload" : "publish"}”.`
        if (!button("publish")) return "This cannot be published yet. See the dialog for why."
        setAsk({
          press: "publish",
          question: own ? "Upload this to the pull request?" : "Publish this to the pull request?",
          yes: own ? "Upload" : "Publish",
          where: place,
        })
      } else return `Heard “${text}”. Say “scroll down” or “cancel”, or hold V and say “${own ? "upload" : "publish"}”.`
      return ""
    }

    if (act === "approve" || act === "clear") {
      if (!byKey) return "Hold V for verdicts and publishing."
      if (!button(act)) return act === "clear" ? "There is no verdict to clear." : "The diff is not on screen yet."
      onShow("diff")
      setAsk({
        press: act,
        question: act === "approve" ? (own ? `Mark ${path} as checked?` : `Approve ${path}?`) : `Clear the verdict on ${path}?`,
        yes: act === "approve" ? (own ? "Looks good" : "Approve") : "Clear",
        where: place,
      })
      return ""
    }
    if (act === "changes") {
      if (!byKey) return "Hold V for verdicts and publishing."
      const open = button("changes")
      if (!open) return "The diff is not on screen yet."
      onShow("files")
      setOpened("note")
      open.click()
      return ""
    }
    if (act === "publish") {
      if (!byKey) return "Hold V for verdicts and publishing."
      const open = button("open-submit")
      if (!open) return document.querySelector<HTMLElement>("[data-voice=open-submit]")?.title || "There is nothing to publish."
      setOpened("submit")
      open.click()
      return ""
    }
    if (act === "down" || act === "up") {
      scroll(document.querySelector(".app-diff .diff-scroll, .app-diff .chunk-stack"), act === "down" ? 1 : -1)
      return ""
    }
    return null
  }

  return { hear, asking, mode, own, confirm, cancel }
}

/** On top of everything, dialogs included: what is being asked, or what can be said. */
export function SpokenPrompt({ spoken, caption }: { spoken: ReturnType<typeof useSpokenReview>; caption: string }) {
  const { asking, mode, own, confirm, cancel } = spoken
  if (!asking && !mode) return null
  const hint =
    mode === "note"
      ? `Say what ${own ? "they should look at" : "needs to change"}, then hold V and say “save”, or say “cancel”.`
      : `Say “scroll down” or “cancel”, or hold V and say “${own ? "upload" : "publish"}”.`
  return createPortal(
    <div className="app-spoken" role={asking ? "alert" : "status"} data-asking={asking ? "" : undefined}>
      <span className="app-spoken__text">
        {asking ? (
          <>
            <b>{asking.question}</b> Hold V and say “confirm”, or say “cancel”.
          </>
        ) : (
          caption || hint
        )}
      </span>
      {asking && (
        <>
          <span key={asking.where + asking.press} className="app-spoken__time" aria-hidden="true" />
          <Button size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" onClick={confirm}>
            {asking.yes}
          </Button>
        </>
      )}
    </div>,
    document.body,
  )
}
