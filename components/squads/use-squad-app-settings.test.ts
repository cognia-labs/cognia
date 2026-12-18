/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import type { AppSettings } from "@cognia/agent-config-types"
import { useSettingsStore } from "@/stores/settings"
import { useSquadAppSettings } from "./use-squad-app-settings"

describe("useSquadAppSettings", () => {
  const initial = useSettingsStore.getState()
  afterEach(() => useSettingsStore.setState(initial, true))

  it("follows the live settings snapshot", () => {
    const settings = { defaultProvider: "openai", defaultModel: "gpt-5.6" } as AppSettings
    useSettingsStore.setState({ settings })
    const { result, unmount } = renderHook(() => useSquadAppSettings())
    expect(result.current).toBe(settings)

    const next = { ...settings, defaultModel: "gpt-5.6-mini" } as AppSettings
    act(() => useSettingsStore.setState({ settings: next }))
    expect(result.current).toBe(next)
    unmount()
  })

  it("is null before settings load", () => {
    useSettingsStore.setState({ settings: null as unknown as AppSettings })
    const { result, unmount } = renderHook(() => useSquadAppSettings())
    expect(result.current).toBeNull()
    unmount()
  })
})
