import { Popover } from "../components/index.ts"
import type { Voice } from "./useVoice.ts"
import "./voice.css"

/** Sits in the chat's toolbar: hands-free commands on or off, and the microphone for dictation. */
export function VoiceButtons({ voice, holdKey }: { voice: Voice; holdKey: boolean }) {
  const { status, handsFree, error } = voice
  const dictating = voice.dictating || voice.talking === "held"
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
        title={
          unavailable
            ? (error ?? "Voice is not available here")
            : handsFree
              ? "Listening for navigation commands while this window is in front — anything the microphone hears counts. Hold V for verdicts and publishing. Click to turn off."
              : "Listen for navigation commands without pressing anything (anything the microphone hears counts)"
        }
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
        title={
          unavailable
            ? (error ?? "Voice is not available here")
            : dictating
              ? "Stop dictating"
              : `Dictate${holdKey ? ", or hold V while you talk" : ""}. Say “send” to send.`
        }
        onClick={voice.toggleDictation}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <rect x="9" y="3" width="6" height="11" rx="3" fill={dictating ? "currentColor" : "none"} />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
      </button>
      <MicrophonePicker voice={voice} />
    </>
  )
}

/** Only there when there is something to choose, or a chosen microphone is missing. */
function MicrophonePicker({ voice }: { voice: Voice }) {
  const { microphones, microphone, status } = voice
  const missing = microphone && !microphones.some((m) => m.id === microphone.id) ? microphone : null
  if (status === "unavailable" || (microphones.length < 2 && !missing)) return null
  const standard = microphones.find((m) => m.standard)
  const option = (
    id: string | null,
    label: string,
    note: string | undefined,
    choice: { id: string; name: string } | null,
    close: () => void,
  ) => (
    <label key={id ?? "system"} className="mfv-device">
      <input
        type="radio"
        name="mfv-device"
        checked={(microphone?.id ?? null) === id}
        onChange={() => voice.chooseMicrophone(choice)}
        onClick={(e) => e.detail > 0 && close()}
      />
      <span>
        {label}
        {note ? <small>{note}</small> : null}
      </span>
    </label>
  )
  return (
    <Popover
      placement="top"
      align="end"
      aria-label="Microphone"
      onOpenChange={(open) => open && voice.refreshMicrophones()}
      trigger={({ toggle, open: _open, ...aria }) => (
        <button
          type="button"
          className="mfv-pick"
          aria-label={`Microphone: ${microphone?.name ?? "system default"}`}
          title="Choose the microphone"
          onClick={toggle}
          {...aria}
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      )}
    >
      {({ close }) => (
        <fieldset className="mfv-devices">
          <legend>Microphone</legend>
          {option(null, "System default", standard?.name, null, close)}
          {microphones.map((m) => option(m.id, m.name, undefined, { id: m.id, name: m.name }, close))}
          {missing ? option(missing.id, missing.name, "Not connected. Using the system default.", missing, close) : null}
        </fieldset>
      )}
    </Popover>
  )
}

/** One line above the text field: what is being heard, or why nothing is. */
export function VoiceCaption({ voice }: { voice: Voice }) {
  const { status, dictating, talking, caption, error } = voice
  const wait = talking === "held" ? "Listening… let go of V when you are done" : dictating ? "Listening… say “send” to send" : ""
  const text =
    status === "preparing"
      ? "Getting the speech model ready…"
      : error && status !== "unavailable"
        ? error
        : caption
          ? caption
          : !wait || status === "listening"
            ? wait
            : "Starting the microphone…"
  return text ? (
    <div className={error ? "mfv-caption mfv-caption--error" : "mfv-caption"} role={error ? "alert" : undefined}>
      {text}
    </div>
  ) : null
}
