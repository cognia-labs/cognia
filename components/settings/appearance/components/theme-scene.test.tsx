import { render } from "@testing-library/react"
import { defaultThemeColors } from "@/lib/appearance"
import { ThemeScene } from "./theme-scene"

it("paints the colours that decide how a palette feels, and is hidden from a screen reader", () => {
  const colors = {
    ...defaultThemeColors("light"),
    background: "#010101",
    sidebar: "#020202",
    sidebarAccent: "#030303",
    primary: "#040404",
    link: "#050505",
    chart1: "#060606",
  }
  const { container } = render(<ThemeScene colors={colors} className="extra" />)
  const svg = container.querySelector("svg")!
  expect(svg).toHaveAttribute("aria-hidden", "true")
  expect(svg).toHaveClass("extra")
  // Button sizes every svg in it to an icon unless the class names a size.
  expect(svg.matches("[class*='size-']")).toBe(true)
  const fills = new Set(
    [...svg.querySelectorAll("[fill]")].map((node) => node.getAttribute("fill"))
  )
  for (const key of [
    "background",
    "sidebar",
    "sidebarAccent",
    "primary",
    "link",
    "chart1",
  ] as const)
    expect(fills).toContain(colors[key])
})
