/** Where speech comes from: the Mac's own recogniser through Rust, or a test's stand-in. */
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"

export type VoiceEvent =
  | { type: "state"; state: "preparing" | "listening" }
  | { type: "partial"; text: string }
  | { type: "utterance"; text: string }
  | { type: "error"; code: "unsupported" | "permission" | "model" | "microphone"; message: string }
  /** It stopped without being told to. */
  | { type: "ended" }

export interface VoiceSource {
  /** `ask` may show the microphone prompt and fetch Apple's speech model: only for a click. */
  start(ask: boolean, words: string[]): Promise<void>
  stop(): Promise<void>
  on(cb: (event: VoiceEvent) => void): () => void
}

export const tauriVoice = (): VoiceSource => ({
  start: (ask, words) => invoke("voice_start", { ask, words }),
  stop: () => invoke("voice_stop"),
  on(cb) {
    const off = listen<VoiceEvent>("voice://event", (e) => cb(e.payload))
    return () => void off.then((stop) => stop())
  },
})

/** Development and tests: `window.__mfVoice.say("next chunk")` speaks. */
export function mockVoice(): VoiceSource & { say(text: string): void; emit(event: VoiceEvent): void; running: boolean; granted: boolean } {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const mock = {
    running: false,
    granted: new URLSearchParams(window.location.search).get("mic") === "granted",
    async start(ask: boolean) {
      if (ask) mock.granted = true
      mock.running = mock.granted
      queueMicrotask(() => mock.emit(mock.granted ? { type: "state", state: "listening" } : { type: "error", code: "permission", message: "MeatFirewall may not use the microphone yet." }))
    },
    async stop() { mock.running = false },
    on(cb: (event: VoiceEvent) => void) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    emit(event: VoiceEvent) { for (const cb of listeners) cb(event) },
    say(text: string) {
      if (!mock.running) return
      mock.emit({ type: "partial", text })
      mock.emit({ type: "utterance", text })
    },
  }
  return mock
}
