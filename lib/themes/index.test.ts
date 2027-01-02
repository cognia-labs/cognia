import { literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import type { CustomTheme, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { resolveActiveThemeColors, type ResolveActiveThemeArgs } from "./index"
import { withAccentColor } from "./palette-recipe"
import { paletteColors } from "./palettes"

const MODES = ["light", "dark"] as const

const resolve = (args: Partial<ResolveActiveThemeArgs> = {}) =>
  resolveActiveThemeColors({
    colorTheme: "default",
    resolvedTheme: "light",
    activeCustomThemeId: null,
    customThemes: [],
    ...args,
  })

const saved = (
  light: Partial<ThemeColors>,
  dark: Partial<ThemeColors> = light
): Partial<ResolveActiveThemeArgs> => ({
  activeCustomThemeId: "t1",
  customThemes: [
    { id: "t1", name: "X", tokens: { light, dark } as CustomTheme["tokens"] } satisfies CustomTheme,
  ],
})

describe("resolveActiveThemeColors", () => {
  it.each(MODES)("paints the shipped palette in %s mode when nothing is saved", (mode) => {
    expect(resolve({ resolvedTheme: mode })).toEqual({
      themeSource: "preset",
      colors: literalThemeColors(mode),
    })
    expect(resolve({ resolvedTheme: mode, colorTheme: "nord" }).colors).toEqual(
      paletteColors("nord", mode)
    )
  })

  it("falls back to the shipped palette for an id nobody knows", () => {
    expect(resolve({ colorTheme: "unknown" as never }).colors).toEqual(literalThemeColors("light"))
    expect(resolve({ colorTheme: "nord", activeCustomThemeId: "gone" })).toEqual({
      themeSource: "preset",
      colors: paletteColors("nord", "light"),
    })
  })

  it("reads each mode of a saved theme from its own set", () => {
    const theme = saved({ primary: "#aaaaaa" }, { primary: "#ff00ff" })
    expect(resolve(theme)).toMatchObject({ themeSource: "custom", colors: { primary: "#aaaaaa" } })
    expect(resolve({ ...theme, resolvedTheme: "dark" }).colors.primary).toBe("#ff00ff")
  })

  it("fills a colour a saved theme left out from the mode it is missing in", () => {
    const { colors } = resolve({ ...saved({ primary: "#abcdef" }), resolvedTheme: "dark" })
    expect(colors.background).toBe(literalThemeColors("dark").background)
  })

  it("leaves the shipped palette showing under a row without colours of its own", () => {
    const row = { id: "t1", name: "X", colors: { primary: "#abcdef" } } as unknown as CustomTheme
    const result = resolve({
      colorTheme: "nord",
      activeCustomThemeId: "t1",
      customThemes: [row],
    })
    expect(result).toEqual({ themeSource: "custom", colors: paletteColors("nord", "light") })
  })
})

describe("the sidebar of a saved theme", () => {
  const untouched = literalThemeColors("dark")

  it("follows the page when the theme never touched it", () => {
    for (const sidebar of [{}, { sidebar: untouched.sidebar }]) {
      const { colors } = resolve({
        ...saved({ background: "#102030", foreground: "#e0e0e0", accent: "#33aaff", ...sidebar }),
        resolvedTheme: "dark",
      })
      expect(colors).toMatchObject({
        sidebar: "#102030",
        sidebarForeground: "#e0e0e0",
        sidebarAccent: "#33aaff",
      })
    }
  })

  it("keeps a colour that was set for it", () => {
    const { colors } = resolve({
      ...saved({ background: "#102030", foreground: "#e0e0e0", sidebar: "#abcdef" }),
      resolvedTheme: "dark",
    })
    expect(colors).toMatchObject({ sidebar: "#abcdef", sidebarForeground: "#e0e0e0" })
  })

  it("keeps its default next to a page that is at its default too", () => {
    const { colors } = resolve({ ...saved({ primary: "#ff00ff" }), resolvedTheme: "dark" })
    expect(colors.sidebar).toBe(untouched.sidebar)
    expect(colors.sidebarPrimary).toBe("#ff00ff")
  })
})

describe("an accent colour", () => {
  it.each(MODES)("goes over a shipped and a saved palette alike in %s mode", (mode) => {
    const accentColor = "#e11d48"
    const shipped = resolve({ colorTheme: "ocean", resolvedTheme: mode, accentColor })
    expect(shipped.colors).toEqual(withAccentColor(paletteColors("ocean", mode), accentColor, mode))
    // The hover fill stays the palette's own.
    expect(shipped.colors.accent).toBe(paletteColors("ocean", mode).accent)

    const own = saved({ primary: "#111111", background: "#fffdf5" })
    const { colors } = resolve({ ...own, resolvedTheme: mode, accentColor })
    expect(colors.primary).not.toBe("#111111")
    expect(colors.background).toBe("#fffdf5")
  })

  it("changes nothing when there is none", () => {
    for (const accentColor of [null, undefined, ""]) {
      expect(resolve({ colorTheme: "forest", accentColor }).colors).toEqual(
        paletteColors("forest", "light")
      )
    }
  })
})
