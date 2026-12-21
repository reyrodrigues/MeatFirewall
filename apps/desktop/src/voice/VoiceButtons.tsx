import type { Voice } from "./useVoice.ts"
import "./voice.css"

/** Sits in the chat's toolbar: hands-free commands on or off, and the microphone for dictation. */
export function VoiceButtons({ voice }: { voice: Voice }) {
  const { status, dictating, handsFree, error } = voice
  const unavailable = status === "unavailable"
  const live = status === "listening"
  return (
    <>
      <button
        type="button"
        className="mfv-hands"
        aria-pressed={handsFree}
        disabled={unavailable}
        data-live={(handsFree && live) || undefined}
        title={unavailable ? (error ?? "Voice is not available here") : handsFree ? "Listening for commands such as “next chunk” while this window is in front. Click to turn off." : "Listen for commands without pressing anything"}
        onClick={voice.toggleHandsFree}
      >
        <span className="mfv-dot" aria-hidden="true" />
        Hands-free
      </button>
      <button
        type="button"
        className="mfv-mic"
        aria-label={dictating ? "Stop dictating" : "Dictate a question"}
        aria-pressed={dictating}
        disabled={unavailable}
        data-live={(dictating && live) || undefined}
        title={unavailable ? (error ?? "Voice is not available here") : dictating ? "Stop dictating" : "Dictate. Say “send” to send."}
        onClick={voice.toggleDictation}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <rect x="9" y="3" width="6" height="11" rx="3" fill={dictating ? "currentColor" : "none"} />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
      </button>
    </>
  )
}

/** One line above the text field: what is being heard, or why nothing is. */
export function VoiceCaption({ voice }: { voice: Voice }) {
  const { status, dictating, caption, error } = voice
  const text = status === "preparing" ? "Getting Apple's speech model ready…" : error && status !== "unavailable" ? error : caption ? caption : dictating ? (status === "listening" ? "Listening… say “send” to send" : "Starting the microphone…") : ""
  return text ? <div className={error ? "mfv-caption mfv-caption--error" : "mfv-caption"} role={error ? "alert" : undefined}>{text}</div> : null
}
