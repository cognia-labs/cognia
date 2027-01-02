import { act, renderHook } from "@testing-library/react"
import { literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import { registerPluginTheme, unregisterPluginTheme } from "@/lib/theme/theme-registry"
import { paletteColors } from "@/lib/themes/palettes"
import type { CustomTheme, ThemeChoice } from "@cognia/plugin-contract/types/plugin/plugin"
import { useThemeLibrary } from "./use-theme-library"

jest.mock("next-intl", () => {
  const t = (key: string) => `name-${key}`
  return { useTranslations: () => t }
})
let mockResolved: string | undefined = "light"
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: mockResolved }) }))
const mockEnsure = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/boot/capabilities", () => ({
  ensureBootCapability: (id: string) => mockEnsure(id),
}))
const NO_THEMES: CustomTheme[] = []
const mockState = {
  colorTheme: "nord",
  activeCustomThemeId: null as string | null,
  activePluginThemeId: null as string | null,
  darkModeTheme: null as ThemeChoice | null,
  customThemes: NO_THEMES,
  accentColor: null as string | null,
  settings: {},
}
const initial = { ...mockState }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) => selector(mockState),
}))

const use = (patch: Partial<typeof mockState> = {}) => {
  Object.assign(mockState, initial, patch)
  return renderHook(useThemeLibrary).result
}

beforeEach(() => {
  mockResolved = "light"
})

it("uses one theme for both modes until dark has its own", () => {
  const library = use().current
  expect(library.paired).toBe(false)
  expect(library.choices).toEqual({
    light: { kind: "preset", id: "nord" },
    dark: { kind: "preset", id: "nord" },
  })
  expect(library.nameOf(library.choices.dark)).toBe("name-nord")
  expect(library.painted.dark.background).toBe(paletteColors("nord", "dark").background)
})

it("paints each mode in its own theme", () => {
  const library = use({ darkModeTheme: { kind: "preset", id: "ocean" } }).current
  expect(library.paired).toBe(true)
  expect(library.painted.light.background).toBe(paletteColors("nord", "light").background)
  expect(library.painted.dark.background).toBe(paletteColors("ocean", "dark").background)
})

it("keeps the palette without the accent colour for the swatches", () => {
  const { painted, plain } = use({ accentColor: "#dc2f4f" }).current
  expect(plain.light.primary).toBe(paletteColors("nord", "light").primary)
  expect(painted.light.primary).not.toBe(plain.light.primary)
})

it("counts as light until the mode is known", () => {
  mockResolved = undefined
  expect(use().current.mode).toBe("light")
  mockResolved = "dark"
  expect(use().current.mode).toBe("dark")
})

it("lists a plugin's theme when the plugin arrives, and names the palette under one that left", () => {
  const library = use({ activePluginThemeId: "demo.ink" })
  expect(mockEnsure).toHaveBeenCalledWith("plugin-runtime")
  const choice: ThemeChoice = { kind: "plugin", id: "demo.ink" }
  expect(library.current.nameOf(choice)).toBe("name-nord")
  act(
    () =>
      void registerPluginTheme({
        id: "demo.ink",
        name: "Ink",
        pluginId: "demo",
        isDark: true,
        variables: {},
        colors: { ...literalThemeColors("dark"), background: "#101010" },
      })
  )
  expect(library.current.nameOf(choice)).toBe("Ink")
  expect(library.current.painted.dark.background).toBe("#101010")
  act(() => void unregisterPluginTheme("demo.ink"))
  expect(library.current.nameOf(choice)).toBe("name-nord")
})
