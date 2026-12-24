import { describe, expect, it } from "vitest"
import { initialReviewState, reviewReducer, shownFor, type ReviewAction, type ReviewState } from "./reviewState.ts"

const run = (...actions: ReviewAction[]) => actions.reduce<ReviewState>(reviewReducer, initialReviewState)
const shown = (epoch: number, prId: string, path: string, hash: string): ReviewAction => ({
  type: "diffShown",
  diff: { epoch, prId, path, hash, chunks: [] },
})

describe("review state", () => {
  const a = run({ type: "selectPr", prId: "p" }, { type: "selectFile", prId: "p", path: "a" })

  it("ignores a late answer for a file that left the PR, once another took its place", () => {
    const moved = reviewReducer(reviewReducer(a, { type: "pin", prId: "p", path: "b" }), shown(a.epoch, "p", "b", "hb"))
    expect(shownFor(reviewReducer(moved, shown(a.epoch, "p", "a", "ha")), "p", "b")?.hash).toBe("hb")
  })

  it("forgets the hash as soon as the file changes, and ignores the old file's late answer", () => {
    const withA = reviewReducer(a, shown(a.epoch, "p", "a", "ha"))
    expect(shownFor(withA, "p", "a")?.hash).toBe("ha")
    const onB = reviewReducer(withA, { type: "selectFile", prId: "p", path: "b" })
    expect(shownFor(onB, "p", "b")).toBeNull()
    expect(shownFor(reviewReducer(onB, shown(a.epoch, "p", "a", "ha")), "p", "b")).toBeNull()
  })

  it("does not revive a hash after A → B → A", () => {
    const back = [
      shown(a.epoch, "p", "a", "ha"),
      { type: "selectFile", prId: "p", path: "b" } as const,
      { type: "selectFile", prId: "p", path: "a" } as const,
    ].reduce(reviewReducer, a)
    expect(shownFor(back, "p", "a")).toBeNull()
    // The first visit's answer arriving now is still too old.
    expect(shownFor(reviewReducer(back, shown(a.epoch, "p", "a", "ha")), "p", "a")).toBeNull()
    expect(shownFor(reviewReducer(back, shown(back.epoch, "p", "a", "ha2")), "p", "a")?.hash).toBe("ha2")
  })

  it("keeps each PR's file, and a late callback for another PR does not switch", () => {
    const other = reviewReducer(a, { type: "selectPr", prId: "q" })
    const late = reviewReducer(other, { type: "selectFile", prId: "p", path: "z" })
    expect(late.prId).toBe("q")
    expect(late.epoch).toBe(other.epoch)
    expect(late.paths.p).toBe("z")
  })

  it("never shows one PR's hash for the same path in another", () => {
    const withA = reviewReducer(a, shown(a.epoch, "p", "a", "ha"))
    expect(shownFor(withA, "q", "a")).toBeNull()
    expect(shownFor(reviewReducer(withA, { type: "selectPr", prId: "q" }), "q", "a")).toBeNull()
  })

  it("drops the hash when the diff cannot be loaded", () => {
    const failed = [shown(a.epoch, "p", "a", "ha"), { type: "diffFailed", epoch: a.epoch } as const].reduce(reviewReducer, a)
    expect(shownFor(failed, "p", "a")).toBeNull()
  })

  it("pinning a default neither switches PR nor remounts the diff", () => {
    const pinned = run({ type: "pin", prId: "p" }, { type: "pin", prId: "p", path: "a" })
    expect(pinned).toMatchObject({ prId: "p", epoch: 0, paths: { p: "a" } })
    expect(reviewReducer(pinned, { type: "pin", prId: "x" }).prId).toBe("p")
  })
})
