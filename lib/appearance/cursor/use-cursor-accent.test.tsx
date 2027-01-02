import { act, renderHook } from "@testing-library/react"
import { useCursorAccentColor } from "./use-cursor-accent"
import { useSettingsStore } from "@/stores/settings"
import { paletteColors } from "@/lib/themes/palettes"
import type { CustomTheme } from "@cognia/plugin-contract/types/plugin/plugin"

jest.mock("next-themes", () => ({ useTheme: jest.fn(() => ({ resolvedTheme: "dark" })) }))

import { useTheme } from "next-themes"

const useThemeMock = useTheme as jest.Mock

afterEach(() => {
  useSettingsStore.setState({
    colorTheme: "default",
    accentColor: null,
    customThemes: [],
    activeCustomThemeId: null,
    darkModeTheme: null,
    settings: null,
  })
})

describe("useCursorAccentColor", () => {
  it("returns undefined while next-themes has not settled — better than a wrong hue", () => {
    useThemeMock.mockReturnValue({ resolvedTheme: undefined })
    const { result } = renderHook(() => useCursorAccentColor())
    expect(result.current).toBeUndefined()
  })

  it("resolves the active preset's primary for the dark variant", () => {
    useThemeMock.mockReturnValue({ resolvedTheme: "dark" })
    useSettingsStore.setState({ colorTheme: "rose" })
    const { result } = renderHook(() => useCursorAccentColor())
    expect(result.current).toBe(paletteColors("rose", "dark").primary)
  })

  it("resolves a different value for the light variant of the same preset", () => {
    useSettingsStore.setState({ colorTheme: "rose" })
    useThemeMock.mockReturnValue({ resolvedTheme: "light" })
    const { result: light } = renderHook(() => useCursorAccentColor())
    useThemeMock.mockReturnValue({ resolvedTheme: "dark" })
    const { result: dark } = renderHook(() => useCursorAccentColor())
    expect(light.current).not.toBe(dark.current)
  })

  it("follows a standalone accent override", () => {
    useThemeMock.mockReturnValue({ resolvedTheme: "dark" })
    const { result } = renderHook(() => useCursorAccentColor())
    const before = result.current
    act(() => useSettingsStore.setState({ accentColor: "#00b894" }))
    expect(result.current).not.toBe(before)
  })

  it("follows a saved theme, and the one dark mode has of its own", () => {
    const theme = {
      id: "mine",
      name: "Mine",
      tokens: { light: { primary: "#112233" }, dark: { primary: "#aabbcc" } },
    } as CustomTheme
    useThemeMock.mockReturnValue({ resolvedTheme: "dark" })
    useSettingsStore.setState({ customThemes: [theme], activeCustomThemeId: "mine" })
    const { result } = renderHook(() => useCursorAccentColor())
    expect(result.current).toBe("#aabbcc")
    act(() => useSettingsStore.setState({ darkModeTheme: { kind: "preset", id: "nord" } }))
    expect(result.current).toBe(paletteColors("nord", "dark").primary)
  })
})
