import { useId, useState } from "react"
import type { ChatMessage } from "@meatfirewall/shared"

function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`
  if (seconds < 60) return unit(seconds, "second")
  const rest = seconds % 60
  return `${unit(Math.floor(seconds / 60), "minute")}${rest ? ` ${unit(rest, "second")}` : ""}`
}

/** What the model thinks: open while there is nothing else to read, one line once the answer begins. */
export function Thinking({ message: m, onExpand }: { message: ChatMessage; onExpand(): void }) {
  const body = useId()
  /** Set once the person has opened or closed it. */
  const [choice, setChoice] = useState<boolean | null>(null)
  // It may think again between tool calls, after its first words.
  const [seen, setSeen] = useState({ reasoning: m.reasoning, text: m.text, thinking: !m.text })
  if (seen.reasoning !== m.reasoning || seen.text !== m.text)
    setSeen({ reasoning: m.reasoning, text: m.text, thinking: seen.text === m.text })
  const streaming = m.status === "streaming"
  const open = choice ?? (streaming && !m.text)
  return (
    <div className="mfc-thinking">
      <button
        type="button"
        className="mfc-thinking__line"
        aria-expanded={open}
        aria-controls={open ? body : undefined}
        onClick={() => {
          if (!open) onExpand()
          setChoice(!open)
        }}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {streaming && seen.thinking ? "Thinking" : "Thought"} for {duration(m.reasoningMs ?? 0)}
      </button>
      {open && (
        <div id={body} className="mfc-thinking__text mfc-plain">
          {m.reasoning!.trim()}
        </div>
      )}
    </div>
  )
}
