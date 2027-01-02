import { act, renderHook } from "@testing-library/react"
import { __resetThemeRegistryForTesting, registerPluginTheme } from "@/lib/theme/theme-registry"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type { AppSettings } from "@cognia/agent-config-types"
import { useActiveTheme } from "./use-active-theme"

let mockResolvedTheme: string | undefined = "light"
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: mockResolvedTheme }) }))

const store = (settings: Partial<AppSettings>) =>
  useSettingsStore.setState({ settings: { id: "singleton", ...settings } as AppSettings })

beforeEach(() => {
  mockResolvedTheme = "light"
  __resetThemeRegistryForTesting()
  store({})
})

it("gives the theme of the mode on screen", () => {
  store({ colorTheme: "ocean", darkModeTheme: { kind: "custom", id: "mine" } })
  const { result, rerender } = renderHook(() => useActiveTheme())
  expect(result.current).toMatchObject({
    mode: "light",
    colorTheme: "ocean",
    activeCustomThemeId: null,
  })
  mockResolvedTheme = "dark"
  rerender()
  expect(result.current).toMatchObject({ mode: "dark", activeCustomThemeId: "mine" })
})

it("has no mode until next-themes has settled", () => {
  mockResolvedTheme = undefined
  expect(renderHook(() => useActiveTheme()).result.current.mode).toBeNull()
})

it("finds a plugin theme once its plugin has registered it", () => {
  store({ activePluginThemeId: "demo.neon" })
  const { result } = renderHook(() => useActiveTheme())
  expect(result.current.pluginTheme).toBeNull()
  act(() => {
    registerPluginTheme({ id: "demo.neon", name: "Neon", pluginId: "demo", variables: {} })
  })
  expect(result.current.pluginTheme).toMatchObject({ id: "demo.neon" })
})

it("stays the same value while nothing a palette depends on changes", () => {
  store({ colorTheme: "ocean" })
  const { result } = renderHook(() => useActiveTheme())
  const before = result.current
  act(() => useSettingsStore.setState((s) => ({ settings: { ...s.settings!, userName: "x" } })))
  expect(result.current).toBe(before)
  act(() =>
    useSettingsStore.setState((s) => ({ settings: { ...s.settings!, accentColor: "#f00" } }))
  )
  expect(result.current).not.toBe(before)
})
