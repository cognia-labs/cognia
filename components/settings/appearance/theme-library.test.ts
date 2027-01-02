import { literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import type { PluginTheme } from "@/lib/theme/theme-registry"
import { PALETTES, paletteColors } from "@/lib/themes/palettes"
import type { CustomTheme, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import {
  findThemeEntry,
  listThemeEntries,
  themeEntryColors,
  themeEntryNote,
  themeEntryTokens,
} from "./theme-library"

const saved: CustomTheme = {
  id: "c1",
  name: "Mine",
  baseVariant: "dark",
  derivedVariant: "light",
  tokens: {
    light: { primary: "#112233" } as ThemeColors,
    dark: { primary: "#aabbcc" } as ThemeColors,
  },
}
const bare: CustomTheme = { id: "c2", name: "Bare" }
const plugin: PluginTheme = {
  id: "demo.ink",
  name: "Ink",
  pluginId: "demo",
  isDark: true,
  variables: {},
  colors: { ...literalThemeColors("dark"), primary: "#ff8800" },
}
const cssOnly: PluginTheme = { id: "demo.css", name: "CSS", pluginId: "demo", variables: {} }

const entries = listThemeEntries({
  customThemes: [saved, bare],
  pluginThemes: [plugin, cssOnly],
  paletteName: (id) => `name:${id}`,
})
const entry = (kind: "preset" | "custom" | "plugin", id: string) =>
  findThemeEntry(entries, { kind, id } as Parameters<typeof findThemeEntry>[1])!

describe("listThemeEntries", () => {
  it("lists shipped, then saved, then plugin themes", () => {
    expect(entries.map((each) => each.group)).toEqual([
      ...PALETTES.map((palette) => palette.group),
      "mine",
      "mine",
      "plugin",
    ])
    expect(entry("preset", "nord")).toMatchObject({ key: "preset:nord", name: "name:nord" })
  })

  it("leaves out a plugin theme that has no colours to show", () => {
    expect(entry("plugin", "demo.css")).toBeUndefined()
  })

  it("marks the newest batch of shipped palettes only", () => {
    expect(entry("preset", "graphite").fresh).toBe(true)
    expect(entry("preset", "default").fresh).toBeFalsy()
    expect(entry("custom", "c1").fresh).toBeFalsy()
  })
})

describe("themeEntryNote", () => {
  it("says when a mode shows something other than the theme's own colours", () => {
    expect(themeEntryNote(entry("preset", "nord"), "dark")).toBeNull()
    expect(themeEntryNote(entry("custom", "c1"), "dark")).toBeNull()
    expect(themeEntryNote(entry("custom", "c1"), "light")).toBe("derived")
    expect(themeEntryNote(entry("custom", "c2"), "light")).toBe("dormant")
    expect(themeEntryNote(entry("plugin", "demo.ink"), "light")).toBe("fixed")
  })
})

describe("themeEntryColors", () => {
  it("draws each kind of theme with what the page would use", () => {
    const nord = themeEntryColors(entry("preset", "nord"), "light", "default")
    expect(nord.background).toBe(paletteColors("nord", "light").background)
    expect(themeEntryColors(entry("custom", "c1"), "dark", "default").primary).toBe("#aabbcc")
    expect(themeEntryColors(entry("plugin", "demo.ink"), "light", "default").primary).toBe(
      "#ff8800"
    )
  })

  it("draws the shipped palette that shows through a theme without colours", () => {
    expect(themeEntryColors(entry("custom", "c2"), "light", "ocean").primary).toBe(
      paletteColors("ocean", "light").primary
    )
  })

  it("keeps what it drew", () => {
    for (const each of [
      entry("preset", "nord"),
      entry("custom", "c1"),
      entry("plugin", "demo.ink"),
    ]) {
      expect(themeEntryColors(each, "dark", "default")).toBe(
        themeEntryColors(each, "dark", "default")
      )
    }
  })
})

describe("themeEntryTokens", () => {
  it("hands over a saved theme's own colours and writes a shipped one's out", () => {
    expect(themeEntryTokens(entry("custom", "c1"))).toBe(saved.tokens)
    const { light, dark } = themeEntryTokens(entry("preset", "nord"))
    expect(light).toMatchObject(paletteColors("nord", "light"))
    expect(dark).toMatchObject(paletteColors("nord", "dark"))
  })
})
