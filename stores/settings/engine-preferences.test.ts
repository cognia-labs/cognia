/** @jest-environment jsdom */
import type { AppSettings } from "@cognia/agent-config-types"
import { renderHook } from "@testing-library/react"
import { saveSettings } from "@/lib/db/settings"
import { useSettingsStore } from "./settings-store"
import { saveAiSdkPreferences, useAiSdkPreferences } from "./engine-preferences"

jest.mock("@/lib/db/settings", () => ({ saveSettings: jest.fn() }))

it("merges with persisted engine preferences even when another window edited the settings", async () => {
  const stored = { id: "singleton", aiSdkRuntime: { minimalDisabled: true } } as AppSettings
  useSettingsStore.setState({ settings: { ...stored, aiSdkRuntime: {} } })
  jest.mocked(saveSettings).mockImplementationOnce(async (next) => ({
    ...stored,
    ...(typeof next === "function" ? next(stored) : next),
  }))
  await saveAiSdkPreferences({ engineMode: "minimal" })
  const { result } = renderHook(() => useAiSdkPreferences())
  expect(result.current).toEqual({ minimalDisabled: true, engineMode: "minimal" })
})
