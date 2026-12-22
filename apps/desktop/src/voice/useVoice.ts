/**
 * When the microphone is open, and what for. Two uses share it: commands, which are heard whenever
 * hands-free is on, and dictation, which the microphone button turns on.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { Microphone, VoiceSource } from "./source.ts"

export type VoiceStatus = "off" | "starting" | "preparing" | "listening" | "unavailable"

export interface Voice {
  status: VoiceStatus
  dictating: boolean
  /** Hands-free is on and may use the microphone. */
  handsFree: boolean
  /** Being said now, or just heard. */
  caption: string
  /** Why it is not listening, once the person has asked it to. */
  error: string | null
  toggleDictation(): void
  stopDictation(): void
  toggleHandsFree(): void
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
  onUtterance(text: string, dictating: boolean): string | void
}

const CAPTION_MS = 2500

export function useVoice({ source, handsFree, onHandsFree, microphone, onMicrophone, allowed, words, onUtterance }: UseVoiceOptions): Voice {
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
  const latest = useRef({ onUtterance, dictating, asking })
  latest.current = { onUtterance, dictating, asking }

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
        if (event.state === "listening") setAsking(false)
      } else if (event.type === "partial") setCaption(event.text)
      else if (event.type === "utterance") setCaption(latest.current.onUtterance(event.text, latest.current.dictating) ?? "")
      else {
        const asked = latest.current.asking || latest.current.dictating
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
        // Without permission yet it simply waits for a click; that is not an error.
        if (event.type === "ended") setError((before) => before ?? "Listening stopped. Click the microphone to start again.")
        else setError(asked || event.code === "microphone" ? event.message : null)
      }
    })
  }, [source])

  const [microphones, setMicrophones] = useState<Microphone[]>([])
  // One may have been plugged in while the person was away.
  const refreshMicrophones = useCallback(() => void source?.devices().then(setMicrophones, () => {}), [source])
  useEffect(() => { if (focused) refreshMicrophones() }, [focused, refreshMicrophones])

  const deviceId = microphone?.id
  const wordsKey = words.join("\n")
  const wordsRef = useRef(words)
  wordsRef.current = words
  const sentWordsKeyRef = useRef<string | null>(null)
  const want = Boolean(source) && status !== "unavailable" && allowed && (focused || asking) && !refused && (dictating || handsFree)
  useEffect(() => {
    if (!source || !want) return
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
      setCaption("")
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
    status, dictating, caption, error,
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
    toggleHandsFree() {
      if (handsFree && refused) return ask()
      if (!handsFree) ask()
      onHandsFree(!handsFree)
    },
  }
}
