/**
 * When the microphone is open, and what for. Three uses share it: commands, which are heard whenever
 * hands-free is on, dictation, which the microphone button turns on, and talking while a key is held.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { Microphone, VoiceSource } from "./source.ts"

export type VoiceStatus = "off" | "starting" | "preparing" | "listening" | "unavailable"

export interface Voice {
  status: VoiceStatus
  dictating: boolean
  /** By holding the key: down now, or let go and the last words are still on their way. */
  talking: "no" | "held" | "finishing"
  /** Hands-free is on and may use the microphone. */
  handsFree: boolean
  /** Being said now, or just heard. */
  caption: string
  /** Why it is not listening, once the person has asked it to. */
  error: string | null
  toggleDictation(): void
  stopDictation(): void
  toggleHandsFree(): void
  press(): void
  /** `away`: the window lost the focus. */
  release(away: boolean): void
  /** Connected now. */
  microphones: Microphone[]
  /** Chosen by the person; null follows the system. */
  microphone: { id: string; name: string } | null
  chooseMicrophone(choice: { id: string; name: string } | null): void
  refreshMicrophones(): void
}

export interface UseVoiceOptions {
  source: VoiceSource | null
  handsFree: boolean
  onHandsFree(on: boolean): void
  microphone: { id: string; name: string } | null
  onMicrophone(choice: { id: string; name: string } | null): void
  /** False while something covers the review, or a note is being written. */
  allowed: boolean
  /** Names to listen out for. */
  words: string[]
  /** Returns what to show about it, if anything. */
  onUtterance(text: string, dictating: boolean, byKey: boolean): string | void
}

const CAPTION_MS = 2500
/** Longer than the last words ever take. */
const FINISH_MS = 5000

export function useVoice({
  source,
  handsFree,
  onHandsFree,
  microphone,
  onMicrophone,
  allowed,
  words,
  onUtterance,
}: UseVoiceOptions): Voice {
  const [status, setStatus] = useState<VoiceStatus>(source ? "off" : "unavailable")
  const [dictating, setDictating] = useState(false)
  const [caption, setCaption] = useState("")
  const [error, setError] = useState<string | null>(null)
  /** It may not listen until the person clicks: no permission, no model, or a broken microphone. */
  const [refused, setRefused] = useState(false)
  /** Counts clicks that may show the system's prompt. */
  const [asks, setAsks] = useState(0)
  /** The system's prompt takes the focus away; that must not stop what it is about. */
  const [asking, setAsking] = useState(false)
  const [focused, setFocused] = useState(() => document.hasFocus())
  const [talking, setTalking] = useState<Voice["talking"]>("no")
  const pressed = useRef(false)
  const keepCaption = useRef(false)
  const latest = useRef({ onUtterance, dictating, asking, talking })
  /** It got as far as listening since it was last started. */
  const listened = useRef(false)
  latest.current = { onUtterance, dictating, asking, talking }

  /** The last words are in and the microphone is closed. Opens it again for whoever still needs it. */
  const settle = useCallback(() => {
    keepCaption.current = true
    setAsking(false)
    setTalking(pressed.current ? "held" : "no")
    setAsks((n) => n + 1)
  }, [])
  useEffect(() => {
    if (talking !== "finishing") return
    const timer = setTimeout(settle, FINISH_MS)
    return () => clearTimeout(timer)
  }, [talking, settle])

  useEffect(() => {
    const on = () => setFocused(true)
    const off = () => setFocused(false)
    window.addEventListener("focus", on)
    window.addEventListener("blur", off)
    return () => {
      window.removeEventListener("focus", on)
      window.removeEventListener("blur", off)
    }
  }, [])

  useEffect(() => {
    if (!source) return
    return source.on((event) => {
      if (event.type === "state") {
        setStatus(event.state)
        if (event.state !== "listening") return
        listened.current = true
        setAsking(false)
        // Let go while the system asked for permission, or the model was being fetched.
        if (!pressed.current && latest.current.talking === "held") setTalking("no")
      } else if (event.type === "partial") setCaption(event.text)
      else if (event.type === "utterance") {
        const { onUtterance, dictating, talking } = latest.current
        setCaption(onUtterance(event.text, dictating || talking !== "no", talking !== "no") ?? "")
      } else if (event.type === "ended" && latest.current.talking === "finishing") settle()
      else {
        const asked = latest.current.asking || latest.current.dictating || latest.current.talking !== "no"
        pressed.current = false
        setTalking("no")
        setAsking(false)
        setDictating(false)
        setCaption("")
        setRefused(true)
        if (event.type === "error" && event.code === "unsupported") {
          setStatus("unavailable")
          setError(event.message)
          return
        }
        setStatus("off")
        // Without permission yet it simply waits for a click; that is not an error. Nor may it say that
        // listening stopped to someone who never started it.
        if (event.type === "ended")
          setError((before) => before ?? (asked || listened.current ? "Listening stopped. Click the microphone to start again." : null))
        else setError(asked || event.code === "microphone" ? event.message : null)
      }
    })
  }, [source, settle])

  const [microphones, setMicrophones] = useState<Microphone[]>([])
  // One may have been plugged in while the person was away.
  const refreshMicrophones = useCallback(() => void source?.devices().then(setMicrophones, () => {}), [source])
  useEffect(() => {
    if (focused) refreshMicrophones()
  }, [focused, refreshMicrophones])

  const deviceId = microphone?.id
  const wordsKey = words.join("\n")
  const wordsRef = useRef(words)
  wordsRef.current = words
  const sentWordsKeyRef = useRef<string | null>(null)
  const want =
    Boolean(source) &&
    status !== "unavailable" &&
    allowed &&
    (focused || asking) &&
    !refused &&
    (dictating || handsFree || talking !== "no")
  useEffect(() => {
    if (!source || !want) return
    listened.current = false
    setStatus("starting")
    setError(null)
    const initialWords = wordsRef.current
    sentWordsKeyRef.current = initialWords.join("\n")
    source.start(latest.current.asking, initialWords, deviceId).catch(() => {
      setStatus("unavailable")
      setAsking(false)
      setDictating(false)
      setError("Voice is not available in this build.")
    })
    return () => {
      sentWordsKeyRef.current = null
      void source.stop().catch(() => {})
      setStatus((s) => (s === "unavailable" ? s : "off"))
      if (!keepCaption.current) setCaption("")
      keepCaption.current = false
    }
  }, [source, want, asks, deviceId])

  // Send updated recognition hint words without restarting the voice helper.
  useEffect(() => {
    if (!source || !want || status !== "listening") return
    if (sentWordsKeyRef.current === wordsKey) return
    sentWordsKeyRef.current = wordsKey
    try {
      void source.words?.(wordsKey ? wordsKey.split("\n") : [])?.catch(() => {})
    } catch {
      // Older/mock host without voice_words support.
    }
  }, [source, want, status, wordsKey])

  // What was heard is shown for a moment, not kept.
  useEffect(() => {
    if (!caption) return
    const timer = setTimeout(() => setCaption(""), CAPTION_MS)
    return () => clearTimeout(timer)
  }, [caption])

  const ask = useCallback(() => {
    // Already listening for the other use: nothing to ask for.
    if (!refused && status !== "off") return
    setRefused(false)
    setAsking(true)
    setAsks((n) => n + 1)
  }, [refused, status])

  return {
    status,
    dictating,
    talking,
    caption,
    error,
    handsFree: handsFree && !refused && status !== "unavailable",
    toggleDictation() {
      if (!dictating) ask()
      setDictating(!dictating)
    },
    microphones,
    microphone,
    refreshMicrophones,
    chooseMicrophone(choice) {
      // A broken one may be why it stopped: try the new one.
      if (refused && error) setRefused(false)
      onMicrophone(choice)
    },
    stopDictation: () => setDictating(false),
    press() {
      if (status === "unavailable") return
      pressed.current = true
      // Pressed again before the last words were in: it opens again after them.
      if (talking !== "no") return
      ask()
      setTalking("held")
    },
    release(away) {
      if (!pressed.current) return
      pressed.current = false
      if (talking !== "held") return
      if (status === "listening" && !away) {
        setTalking("finishing")
        source?.finish().catch(settle)
        return
      }
      // The system's prompt took the focus, or the model is being fetched: that goes on.
      if (status === "preparing" || (away && asking)) return
      setAsking(false)
      setTalking("no")
    },
    toggleHandsFree() {
      if (handsFree && refused) return ask()
      if (!handsFree) ask()
      onHandsFree(!handsFree)
    },
  }
}
