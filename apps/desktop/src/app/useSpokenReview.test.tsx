// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react"
import { createRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TextFieldHandle } from "../review/chat/index.ts"
import { useSpokenReview } from "./useSpokenReview.tsx"

afterEach(() => {
  cleanup()
  document.body.innerHTML = ""
})

function addVoiceButton(target: string, onClick: () => void) {
  const btn = document.createElement("button")
  btn.dataset.voice = target
  btn.addEventListener("click", onClick)
  document.body.appendChild(btn)
  return btn
}

describe("useSpokenReview push-to-talk gating", () => {
  it("refuses hands-free approve, publish, and confirm, and requires holding V", () => {
    const approveClick = vi.fn()
    const openSubmitClick = vi.fn()
    const publishClick = vi.fn()
    addVoiceButton("approve", approveClick)
    addVoiceButton("open-submit", openSubmitClick)
    addVoiceButton("publish", publishClick)

    const { result, rerender } = renderHook(
      ({ submitOpen }: { submitOpen: boolean }) =>
        useSpokenReview({
          path: "src/app.ts",
          own: false,
          where: "pr1:src/app.ts:h1",
          noteOpen: false,
          submitOpen,
          note: createRef<TextFieldHandle | null>(),
          onShow: vi.fn(),
          onCloseSubmit: vi.fn(),
        }),
      { initialProps: { submitOpen: false } },
    )

    // Hands-free approve is refused.
    let msg: string | null = null
    act(() => {
      msg = result.current.hear("approve", false)
    })
    expect(msg).toContain("Hold V")
    expect(result.current.asking).toBeNull()
    expect(approveClick).not.toHaveBeenCalled()

    // Push-to-talk approve asks for confirmation.
    act(() => {
      msg = result.current.hear("approve", true)
    })
    expect(msg).toBe("")
    expect(result.current.asking?.press).toBe("approve")

    // Hands-free confirm is refused and leaves the button unclicked.
    act(() => {
      msg = result.current.hear("confirm", false)
    })
    expect(msg).toContain("Hold V")
    expect(approveClick).not.toHaveBeenCalled()

    // Push-to-talk confirm clicks approve.
    act(() => {
      msg = result.current.hear("confirm", true)
    })
    expect(msg).toBe("")
    expect(approveClick).toHaveBeenCalledTimes(1)

    // Hands-free publish is refused.
    act(() => {
      msg = result.current.hear("publish", false)
    })
    expect(msg).toContain("Hold V")
    expect(openSubmitClick).not.toHaveBeenCalled()

    // Push-to-talk opens submit, and publish inside submit also requires V.
    act(() => {
      msg = result.current.hear("publish", true)
      rerender({ submitOpen: true })
    })
    expect(openSubmitClick).toHaveBeenCalledTimes(1)
    act(() => {
      msg = result.current.hear("publish", false)
    })
    expect(msg).toContain("Hold V")
    expect(result.current.asking).toBeNull()
    act(() => {
      msg = result.current.hear("publish", true)
    })
    expect(result.current.asking?.press).toBe("publish")
    act(() => {
      msg = result.current.hear("confirm", false)
    })
    expect(publishClick).not.toHaveBeenCalled()
    act(() => {
      msg = result.current.hear("confirm", true)
    })
    expect(publishClick).toHaveBeenCalledTimes(1)
  })

  it("still allows hands-free cancel", () => {
    addVoiceButton("approve", vi.fn())
    const { result } = renderHook(() =>
      useSpokenReview({
        path: "src/app.ts",
        own: false,
        where: "pr1:src/app.ts:h1",
        noteOpen: false,
        submitOpen: false,
        note: createRef<TextFieldHandle | null>(),
        onShow: vi.fn(),
        onCloseSubmit: vi.fn(),
      }),
    )
    act(() => {
      result.current.hear("approve", true)
    })
    expect(result.current.asking).not.toBeNull()
    act(() => {
      result.current.hear("cancel", false)
    })
    expect(result.current.asking).toBeNull()
  })
})
