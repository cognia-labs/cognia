import { act, render, screen } from "@testing-library/react"

import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"
import { useSettingsStore } from "@/stores/settings"

import { RefusedCredentialNotice } from "./refused-credential-notice"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const settingsWith = (usage?: object) =>
  useSettingsStore.setState({
    settings: {
      providerSettings: {
        openai: { providerId: "openai", enabled: true, apiKey: "k", apiKeyUsageStats: usage },
      },
    } as never,
  })

afterEach(() => useRefusedSignInStore.getState().forget())

it("is there exactly as long as the key is refused", () => {
  settingsWith({ k: { usageCount: 1, errorCount: 1, lastUsed: 1, refusedAt: 1 } })
  render(<RefusedCredentialNotice providerId="openai" />)
  expect(screen.getByRole("alert")).toHaveTextContent("title")
  act(() => settingsWith())
  expect(screen.queryByRole("alert")).toBeNull()
})
