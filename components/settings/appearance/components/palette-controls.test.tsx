import type { ReactNode } from "react"
import { render, screen } from "@testing-library/react"
import { defaultThemeColors, THEME_TOKEN_CATALOG } from "@/lib/appearance"
import { PaletteControls } from "./palette-controls"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, vals?: Record<string, unknown>) =>
      vals ? `${key}:${Object.values(vals).join()}` : key
    t.rich = (key: string, parts: { link: (chunks: string) => ReactNode }) => parts.link(key)
    return t
  },
}))

it.each(["light", "dark"] as const)("is %s whatever the app is in", (mode) => {
  const colors = { ...defaultThemeColors(mode), primary: "#123456" }
  render(<PaletteControls colors={colors} mode={mode} />)
  const half = screen.getByRole("img", { name: `controls.label:modes.${mode}` })
  expect(half).toHaveClass(mode)
  expect(half).toHaveAttribute("inert")
  expect(half.style.getPropertyValue("--primary")).toBe("#123456")
  // Every colour of the palette, or the app's own would show through.
  for (const { cssVar } of THEME_TOKEN_CATALOG) {
    expect([cssVar, half.style.getPropertyValue(cssVar)]).not.toEqual([cssVar, ""])
  }
})
