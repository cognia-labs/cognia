import { highContrastOverride } from "./high-contrast-presets"
import { wcagContrast } from "./contrast"
import { THEME_COLOR_KEYS } from "./theme-token-catalog"

describe("highContrastOverride", () => {
  it("returns null for 'off'", () => {
    expect(highContrastOverride("off")).toBeNull()
  })

  it("returns a fresh object so callers may mutate", () => {
    const a = highContrastOverride("light")
    const b = highContrastOverride("light")
    expect(a).not.toBe(b)
    expect(a).toEqual(b)
  })

  it.each(["light", "dark"] as const)("%s mode defines all 58 catalog tokens", (mode) => {
    const tokens = highContrastOverride(mode)
    expect(tokens).not.toBeNull()
    if (!tokens) return
    for (const key of THEME_COLOR_KEYS) {
      expect(typeof tokens[key]).toBe("string")
      expect(tokens[key]!.length).toBeGreaterThan(0)
    }
  })

  it.each(["light", "dark"] as const)(
    "%s mode meets WCAG AAA (7:1) across all text, status, link, and chart surfaces",
    (mode) => {
      const tokens = highContrastOverride(mode)
      expect(tokens).not.toBeNull()
      if (!tokens) return
      for (const [fg, bg] of [
        ["foreground", "background"],
        ["cardForeground", "card"],
        ["popoverForeground", "popover"],
        ["mutedForeground", "muted"],
        ["secondaryForeground", "secondary"],
        ["primaryForeground", "primary"],
        ["accentForeground", "accent"],
        ["destructiveForeground", "destructive"],
        ["sidebarForeground", "sidebar"],
        ["sidebarPrimaryForeground", "sidebarPrimary"],
        ["sidebarAccentForeground", "sidebarAccent"],
        ["successForeground", "success"],
        ["warningForeground", "warning"],
        ["infoForeground", "info"],
        ["link", "background"],
        ["link", "card"],
      ] as const) {
        expect(wcagContrast(tokens[fg]!, tokens[bg]!)).toBeGreaterThanOrEqual(7)
      }
      for (const accentKey of [
        "brandAction",
        "brandApproval",
        "success",
        "warning",
        "info",
        "chart1",
        "chart2",
        "chart3",
        "chart4",
        "chart5",
        "workflowTrigger",
        "workflowAction",
        "workflowAi",
        "workflowFlow",
        "workflowData",
        "workflowIo",
        "effortUltra",
      ] as const) {
        expect(wcagContrast(tokens[accentKey]!, tokens.background)).toBeGreaterThanOrEqual(7)
      }
    }
  )
})
