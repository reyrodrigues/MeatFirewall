/** Where speech comes from: a recogniser on this computer, through Rust, or a test's stand-in. */
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

export type VoiceEvent =
  | { type: "state"; state: "preparing" | "listening" }
  | { type: "partial"; text: string }
  | { type: "utterance"; text: string }
  | { type: "error"; code: "unsupported" | "permission" | "model" | "microphone"; message: string }
  /** It stopped without being told to. */
  | { type: "ended" }

/** `standard` is the one the system uses now. */
export interface Microphone {
  id: string
  name: string
  standard: boolean
}

export interface VoiceSource {
  devices(): Promise<Microphone[]>
  /** `ask` may show the microphone prompt and fetch Apple's speech model: only for a click. */
  start(ask: boolean, words: string[], device?: string): Promise<void>
  /** Updates recognition hint words without restarting the helper. Optional on older/mock hosts. */
  words?(words: string[]): Promise<void>
  stop(): Promise<void>
  /** Closes the microphone, still says what was heard until now, and then "ended". */
  finish(): Promise<void>
  on(cb: (event: VoiceEvent) => void): () => void
}

/** Rust runs commands side by side, so each says its place. The clock keeps it rising when the page loads again. */
let turn = 0
const nextTurn = () => (turn = Math.max(turn + 1, Date.now()))

export const tauriVoice = (): VoiceSource => ({
  devices: () => invoke("voice_devices"),
  start: (ask, words, device) => invoke("voice_start", { turn: nextTurn(), ask, words, device }),
  words: (words) => invoke("voice_words", { words }),
  stop: () => invoke("voice_stop", { turn: nextTurn() }),
  finish: () => invoke("voice_finish", { turn: nextTurn() }),
  on(cb) {
    const off = listen<VoiceEvent>("voice://event", (e) => cb(e.payload))
    return () => void off.then((stop) => stop())
  },
})

/** Development and tests: `window.__mfVoice.say("next chunk")` speaks. */
export function mockVoice(): VoiceSource & {
  say(text: string): void
  begin(text: string): void
  emit(event: VoiceEvent): void
  running: boolean
  granted: boolean
  device?: string
  connected: Microphone[]
} {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const mock = {
    running: false,
    unsaid: "",
    device: undefined as string | undefined,
    connected: [
      { id: "built-in", name: "MacBook Pro Microphone", standard: true },
      { id: "usb", name: "Yeti Nano", standard: false },
    ] as Microphone[],
    devices: async () => [...mock.connected],
    granted: new URLSearchParams(window.location.search).get("mic") === "granted",
    async start(ask: boolean, _words: string[], device?: string) {
      mock.device = device
      if (ask) mock.granted = true
      mock.running = mock.granted
      queueMicrotask(() =>
        mock.emit(
          mock.granted
            ? { type: "state", state: "listening" }
            : { type: "error", code: "permission", message: "MeatFirewall may not use the microphone yet." },
        ),
      )
    },
    async words(_words: string[]) {},
    async stop() {
      mock.running = false
      mock.unsaid = ""
    },
    async finish() {
      const { unsaid } = mock
      await mock.stop()
      await new Promise((done) => setTimeout(done, 100))
      if (unsaid) mock.emit({ type: "utterance", text: unsaid })
      mock.emit({ type: "ended" })
    },
    on(cb: (event: VoiceEvent) => void) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    emit(event: VoiceEvent) {
      for (const cb of listeners) cb(event)
    },
    /** Somebody is speaking and has not paused yet. */
    begin(text: string) {
      if (!mock.running) return
      mock.unsaid = text
      mock.emit({ type: "partial", text })
    },
    say(text: string) {
      if (!mock.running) return
      mock.emit({ type: "partial", text })
      mock.emit({ type: "utterance", text })
    },
  }
  return mock
}
