// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { VoiceEvent, VoiceSource } from "./source.ts"
import { useVoice } from "./useVoice.ts"

afterEach(cleanup)

function makeSource(wordsImpl?: (words: string[]) => Promise<void>) {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const start = vi.fn(async (_ask: boolean, _words: string[], _device?: string) => {
    for (const cb of listeners) cb({ type: "state", state: "listening" })
  })
  const stop = vi.fn(async () => {})
  const finish = vi.fn(async () => {})
  const words = wordsImpl ? vi.fn(wordsImpl) : vi.fn(async () => {})
  const source: VoiceSource = {
    devices: async () => [],
    start,
    stop,
    finish,
    words,
    on(cb) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
  return { source, start, stop, finish, words }
}

describe("useVoice words updates", () => {
  it("sends updated words without restarting the voice helper", async () => {
    const { source, start, stop, words } = makeSource()
    vi.spyOn(document, "hasFocus").mockReturnValue(true)

    const { rerender } = renderHook(
      ({ list }: { list: string[] }) =>
        useVoice({
          source,
          handsFree: true,
          onHandsFree: () => {},
          microphone: null,
          onMicrophone: () => {},
          allowed: true,
          words: list,
          onUtterance: () => {},
        }),
      { initialProps: { list: ["alpha.ts"] } },
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(false, ["alpha.ts"], undefined)
    expect(stop).not.toHaveBeenCalled()
    expect(words).not.toHaveBeenCalled()

    rerender({ list: ["alpha.ts", "beta.ts"] })
    await act(async () => {
      await Promise.resolve()
    })
    expect(start).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
    expect(words).toHaveBeenCalledTimes(1)
    expect(words).toHaveBeenCalledWith(["alpha.ts", "beta.ts"])
  })

  it("ignores voice_words rejection gracefully on older hosts", async () => {
    const { source, start, stop, words } = makeSource(async () => {
      throw new Error("Command voice_words not found")
    })
    vi.spyOn(document, "hasFocus").mockReturnValue(true)

    const { result, rerender } = renderHook(
      ({ list }: { list: string[] }) =>
        useVoice({
          source,
          handsFree: true,
          onHandsFree: () => {},
          microphone: null,
          onMicrophone: () => {},
          allowed: true,
          words: list,
          onUtterance: () => {},
        }),
      { initialProps: { list: ["a.ts"] } },
    )

    await act(async () => {
      await Promise.resolve()
    })
    rerender({ list: ["b.ts"] })
    await act(async () => {
      await Promise.resolve()
    })
    expect(words).toHaveBeenCalledWith(["b.ts"])
    expect(start).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
    expect(result.current.status).toBe("listening")
    expect(result.current.error).toBeNull()
  })
})
