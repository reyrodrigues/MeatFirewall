import { cleanup, render } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import type { FileRow } from "@meatfirewall/shared"
import { BrickWall, MAX_BRICKS } from "./BrickWall"

afterEach(cleanup)
const file = (path: string, verdict: "approved" | "changes" | null, stale = false) =>
  ({ path, diffHash: "h", verdict: verdict && { verdict, diffHash: "h", at: 1 }, verdictStale: stale }) as FileRow

it("lays a brick only when a file is decided while someone watches", () => {
  const { container, rerender } = render(<BrickWall prId="p" files={[file("a", "approved"), file("b", null), file("c", "changes", true)]} />)
  const bricks = () => [...container.querySelectorAll(".mf-brick")].map((b) => `${b.getAttribute("data-state")}${b.hasAttribute("data-fresh") ? "!" : ""}`)
  expect(bricks()).toEqual(["approved", "open", "stale"])
  rerender(<BrickWall prId="p" files={[file("a", "approved"), file("b", "changes"), file("c", "changes", true)]} />)
  expect(bricks()).toEqual(["approved", "changes!", "stale"])
  // Taken back and laid again, it drops again.
  rerender(<BrickWall prId="p" files={[file("a", null), file("b", "changes"), file("c", "changes", true)]} />)
  rerender(<BrickWall prId="p" files={[file("a", "approved"), file("b", "changes"), file("c", "changes", true)]} />)
  expect(bricks()[0]).toBe("approved!")
  // Another PR's wall is simply there.
  rerender(<BrickWall prId="q" files={[file("a", "approved"), file("b", "approved")]} />)
  expect(bricks()).toEqual(["approved", "approved"])
})

it("becomes a plain bar when bricks would be specks", () => {
  const { container } = render(<BrickWall prId="p" files={Array.from({ length: MAX_BRICKS + 1 }, (_, i) => file(`f${i}`, null))} />)
  expect(container.querySelector(".mf-brick")).toBeNull()
  expect(container.querySelector(".mf-wall-bar")).not.toBeNull()
})
