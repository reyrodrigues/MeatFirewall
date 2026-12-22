import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import {
  Badge,
  Chip,
  DiffStats,
  SessionCountBadge,
  SeverityDot,
  SeverityPill,
  StatusPill,
  getSeverityLabel,
} from "./Badge"

afterEach(cleanup)

describe("Badge & Severity primitives", () => {
  it("uses 'Moderate' for severity 3 and matches SEVERITY_LABELS for 0..5 (§7.1)", () => {
    expect(getSeverityLabel(0)).toBe("No review needed")
    expect(getSeverityLabel(1)).toBe("Trivial")
    expect(getSeverityLabel(2)).toBe("Low")
    expect(getSeverityLabel(3)).toBe("Moderate")
    expect(getSeverityLabel(4)).toBe("High")
    expect(getSeverityLabel(5)).toBe("Critical")

    render(<SeverityPill severity={3} />)
    expect(screen.getByText("Severity 3 · Moderate")).toBeTruthy()
  })

  it("renders SeverityDot with accessible label", () => {
    render(<SeverityDot severity={5} />)
    expect(screen.getByLabelText("Severity 5 Critical")).toBeTruthy()
  })

  it("renders ◆N session count always in amber including ◆0 (§7.1)", () => {
    const { container } = render(
      <>
        <SessionCountBadge count={0} />
        <SessionCountBadge count={2} />
      </>,
    )
    const nodes = container.querySelectorAll(".mf-session-count")
    expect(nodes).toHaveLength(2)
    expect(nodes[0]?.textContent).toBe("◆0")
    expect(nodes[0]?.getAttribute("data-amber")).toBe("true")
    expect(nodes[1]?.textContent).toBe("◆2")
    expect(nodes[1]?.getAttribute("data-amber")).toBe("true")
  })

  it("formats DiffStats with true minus sign and accessible summary", () => {
    render(<DiffStats additions={1284} deletions={312} />)
    expect(screen.getByLabelText("1284 additions, 312 deletions")).toBeTruthy()
    expect(screen.getByText("+1,284")).toBeTruthy()
    expect(screen.getByText("−312")).toBeTruthy()
  })

  it("renders Badge, StatusPill, and Chip", () => {
    render(
      <>
        <Badge variant="amber">Reviewer</Badge>
        <StatusPill status="matches" />
        <Chip dotColor="blue" imported>
          @dana · Claude
        </Chip>
      </>,
    )
    expect(screen.getByText("Reviewer")).toBeTruthy()
    expect(screen.getByText("As asked")).toBeTruthy()
    expect(screen.getByText("@dana · Claude")).toBeTruthy()
  })
})
