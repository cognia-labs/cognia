/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

import { PluginUsageRing, successRateTone, utilizationTone } from "./plugin-usage-ring"

describe("utilizationTone", () => {
  it("stays calm until most of the bucket is spent", () => {
    expect(utilizationTone(0)).toBe("success")
    expect(utilizationTone(0.54)).toBe("success")
    expect(utilizationTone(0.55)).toBe("warning")
    expect(utilizationTone(0.79)).toBe("warning")
    expect(utilizationTone(0.8)).toBe("destructive")
    expect(utilizationTone(1)).toBe("destructive")
  })
})

describe("successRateTone", () => {
  it("flags anything short of near-perfect", () => {
    expect(successRateTone(1)).toBe("success")
    expect(successRateTone(0.99)).toBe("success")
    expect(successRateTone(0.95)).toBe("warning")
    expect(successRateTone(0.9)).toBe("warning")
    expect(successRateTone(0.5)).toBe("destructive")
  })
})

describe("PluginUsageRing", () => {
  it("draws the filled share as an arc in the tone's colour", () => {
    const { container } = render(<PluginUsageRing value={0.25} tone="warning" testId="ring" />)
    const ring = screen.getByTestId("ring")
    expect(ring).toHaveAttribute("data-tone", "warning")
    const arc = container.querySelector("[data-slot='ring-arc']")
    expect(arc).toHaveClass("stroke-warning")
    const radius = (32 - 4) / 2
    const circumference = 2 * Math.PI * radius
    const [filled] = (arc?.getAttribute("stroke-dasharray") ?? "").split(" ").map(Number)
    expect(filled).toBeCloseTo(circumference / 4)
  })

  it("draws no arc for an empty share and clamps out-of-range values", () => {
    const { container, rerender } = render(<PluginUsageRing value={0} tone="success" />)
    expect(container.querySelector("[data-slot='ring-arc']")).toBeNull()
    rerender(<PluginUsageRing value={3} tone="success" testId="ring" />)
    expect(screen.getByTestId("ring")).toHaveAttribute("data-value", "1")
    rerender(<PluginUsageRing value={Number.NaN} tone="success" testId="ring" />)
    expect(screen.getByTestId("ring")).toHaveAttribute("data-value", "0")
  })

  it("is an image with a name when labelled, decorative otherwise", () => {
    const { rerender, container } = render(
      <PluginUsageRing value={0.5} tone="success" label="Half spent" />
    )
    expect(screen.getByRole("img", { name: "Half spent" })).toBeInTheDocument()
    rerender(<PluginUsageRing value={0.5} tone="success" />)
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
  })
})
