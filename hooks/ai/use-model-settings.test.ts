/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import {
  useCredentialSettings,
  useModelSelectionSettings,
  useProviderModelSources,
  useSettingsLoaded,
} from "./use-model-settings"
import { useSettingsStore } from "@/stores/settings"

const settings = (value: object | null) => useSettingsStore.setState({ settings: value } as never)
const providerSettings = { openai: { providerId: "openai", enabled: true, apiKey: "sk" } }

describe("model settings", () => {
  it("answers before the settings are loaded", () => {
    settings(null)
    const { result } = renderHook(() => useModelSelectionSettings())
    expect(result.current.defaultProvider).toBeUndefined()
    expect(result.current.providerSettings).toBeUndefined()
  })

  it("says when the settings are there, and what a provider signs in with", () => {
    settings(null)
    const { result } = renderHook(() => ({
      loaded: useSettingsLoaded(),
      credential: useCredentialSettings(),
    }))
    expect(result.current.loaded).toBe(false)
    const defaultAccountIds = { anthropic: "work" }
    act(() => settings({ providerSettings, defaultAccountIds, language: "en" }))
    expect(result.current.loaded).toBe(true)
    const { credential } = result.current
    expect(credential).toMatchObject({ providerSettings, defaultAccountIds })
    act(() => settings({ providerSettings, defaultAccountIds, language: "zh-CN" }))
    expect(result.current.credential).toBe(credential)
  })

  it("keeps its answer while other settings change, and follows its own", () => {
    settings({ providerSettings, defaultProvider: "openai", language: "en" })
    const { result } = renderHook(() => ({
      sources: useProviderModelSources(),
      selection: useModelSelectionSettings(),
    }))
    const { sources, selection } = result.current
    expect(sources.providerSettings).toBe(providerSettings)
    expect(selection).toMatchObject({ defaultProvider: "openai", providerSettings })

    act(() => settings({ providerSettings, defaultProvider: "openai", language: "zh-CN" }))
    expect(result.current.sources).toBe(sources)
    expect(result.current.selection).toBe(selection)

    act(() => settings({ providerSettings, defaultProvider: "mistral" }))
    expect(result.current.sources).toBe(sources)
    expect(result.current.selection.defaultProvider).toBe("mistral")
  })
})
