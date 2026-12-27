import { act, renderHook } from "@testing-library/react"

import { recordCredentialVerdict } from "@/lib/ai/routing/provider-credential"
import { useSettingsStore } from "@/stores/settings"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"

import { useRefusedCredentials } from "./use-refused-credentials"

jest.mock("@/lib/diagnostics/bus", () => ({ dispatchHostDiagnostic: jest.fn() }))

afterEach(() => useRefusedSignInStore.getState().forget())

it("follows the saved keys and the sign-ins of every provider", async () => {
  const row = { providerId: "openai", enabled: true, apiKey: "k" }
  useSettingsStore.setState({ settings: { providerSettings: { openai: row } } as never })
  const { result } = renderHook(() => useRefusedCredentials())
  expect([result.current("openai"), result.current("codex")]).toEqual([false, false])

  await act(() => recordCredentialVerdict("codex", {}, { refused: true }))
  expect([result.current("openai"), result.current("codex")]).toEqual([false, true])

  act(() => {
    const refused = { usageCount: 1, errorCount: 1, lastUsed: 1, refusedAt: 1 }
    useSettingsStore.setState({
      settings: {
        providerSettings: { openai: { ...row, apiKeyUsageStats: { k: refused } } },
      } as never,
    })
  })
  expect(result.current("openai")).toBe(true)
})

it("knows of no refusal before the settings are read", () => {
  useSettingsStore.setState({ settings: null })
  const { result } = renderHook(() => useRefusedCredentials())
  expect(result.current("openai")).toBe(false)
})
