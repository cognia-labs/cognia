import { wcagContrast } from "culori"
import { BASE_THEME_COLOR_KEYS, literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import { resolveAppPalette } from "@/lib/appearance/resolve-app-palette"
import { COLOR_THEME_PRESETS, type ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import en from "@/i18n/messages/en/settings/appearance.json"
import zh from "@/i18n/messages/zh-CN/settings/appearance.json"
import { PALETTES, PALETTE_GROUPS, findPalette, paletteColors } from "./palettes"
import { oklchOf } from "./palette-recipe"

const MODES = ["light", "dark"] as const

/** Every made palette in every mode. `default` is the stylesheet's own. */
const MADE = PALETTES.filter((palette) => palette.id !== "default").flatMap((palette) =>
  MODES.map((mode) => [palette.id, mode, paletteColors(palette.id, mode)] as const)
)

describe("the list", () => {
  it("has one row per id, each in a known group", () => {
    expect(PALETTES.map((palette) => palette.id)).toEqual(COLOR_THEME_PRESETS)
    expect(PALETTES.every((palette) => PALETTE_GROUPS.includes(palette.group))).toBe(true)
  })

  it("names every palette in both locales, and no other", () => {
    const ids = [...COLOR_THEME_PRESETS].sort()
    expect(Object.keys(en.palettes.names).sort()).toEqual(ids)
    expect(Object.keys(zh.palettes.names).sort()).toEqual(ids)
  })

  it("starts with the stylesheet default, which a new install shows", () => {
    expect(PALETTES[0].id).toBe("default")
    for (const mode of MODES) {
      expect(paletteColors("default", mode)).toEqual(literalThemeColors(mode))
    }
  })

  it("reads an id nobody ships as the default", () => {
    expect(findPalette("gone")).toBeUndefined()
    expect(paletteColors("gone", "dark")).toEqual(literalThemeColors("dark"))
  })

  it("keeps the palettes apart", () => {
    for (const mode of MODES) {
      const looks = COLOR_THEME_PRESETS.map((id) => {
        const colors = paletteColors(id, mode)
        return [colors.background, colors.primary, colors.sidebarAccent].join()
      })
      expect(new Set(looks).size).toBe(COLOR_THEME_PRESETS.length)
    }
  })
})

describe.each(MADE)("%s in %s mode", (id, mode, colors) => {
  const contrast = (a: keyof ThemeColors, b: keyof ThemeColors) =>
    wcagContrast(colors[a] as string, colors[b] as string)

  it("sets every base token to a hex colour", () => {
    for (const key of BASE_THEME_COLOR_KEYS) expect(colors[key]).toMatch(/^#[0-9a-f]{6}$/)
  })

  it("reads on every surface it puts text on", () => {
    for (const surface of ["background", "card", "popover", "muted", "sidebar"] as const) {
      expect(contrast("foreground", surface)).toBeGreaterThanOrEqual(4.5)
      expect(contrast("mutedForeground", surface)).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast("foreground", "sidebarAccent")).toBeGreaterThanOrEqual(4.5)
    expect(contrast("primaryForeground", "primary")).toBeGreaterThanOrEqual(4.5)
    expect(contrast("destructiveForeground", "destructive")).toBeGreaterThanOrEqual(4.5)
    for (const surface of ["background", "card", "muted"] as const) {
      expect(contrast("link", surface)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it("keeps a switch that is on apart from the page", () => {
    expect(contrast("primary", "background")).toBeGreaterThanOrEqual(3)
  })

  it("keeps the hover and selection fills quiet", () => {
    for (const fill of ["accent", "muted", "secondary", "sidebarAccent"] as const) {
      expect(wcagContrast(colors[fill], colors.background)).toBeLessThan(2)
      expect(oklchOf(colors[fill]).c).toBeLessThan(0.07)
    }
  })

  it("has the lightness its mode promises", () => {
    const { l } = oklchOf(colors.background)
    if (mode === "light") expect(l).toBeGreaterThan(0.9)
    else expect(l).toBeLessThan(0.35)
  })

  it("reaches the page as it is, with no accessibility setting on", () => {
    const { colors: painted } = resolveAppPalette({
      colorTheme: id,
      customThemes: [],
      activeCustomThemeId: null,
      resolvedTheme: mode,
    })
    for (const key of BASE_THEME_COLOR_KEYS) expect([key, painted[key]]).toEqual([key, colors[key]])
  })
})
