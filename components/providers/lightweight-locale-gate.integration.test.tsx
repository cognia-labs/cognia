/** @jest-environment jsdom */
import { useEffect } from "react"
import { render, screen } from "@testing-library/react"

jest.mock("next-intl", () => {
  const React = jest.requireActual("react")
  const Context = React.createContext("en")
  return {
    NextIntlClientProvider: ({
      locale,
      children,
    }: {
      locale: string
      children: React.ReactNode
    }) => <Context.Provider value={locale}>{children}</Context.Provider>,
    useLocale: () => React.useContext(Context),
    useTimeZone: () => "UTC",
    useTranslations: () => (key: string) => key,
  }
})
jest.mock("@/stores/settings", () => {
  const { create } = jest.requireActual("zustand")
  return {
    useSettingsStore: create(() => ({
      loaded: false,
      settings: null,
      refreshSystemLanguage: () => {},
    })),
  }
})
jest.mock("@/lib/tauri/store", () => ({
  getPref: jest.fn(async () => null),
  setPref: jest.fn(async () => {}),
}))
jest.mock("@/i18n/messages", () => ({
  startupMessages: { en: { loading: {} }, "zh-CN": { loading: {} } },
  loadMessages: jest.fn(async () => ({ greeting: "ready" })),
}))
jest.mock("@/components/ui/loading-states", () => ({
  PageLoading: () => <div role="status">loading</div>,
}))
import { useSettingsStore } from "@/stores/settings"
import { loadMessages } from "@/i18n/messages"
import { LightweightLocaleGate, PublicDocumentLocaleGate } from "./lightweight-locale-gate"
import { FullMessagesGate } from "./full-messages-gate"

it("hydrates Chinese lightweight routes without fetching the full English catalog", async () => {
  localStorage.clear()
  jest.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"])
  function Hydrator() {
    useEffect(() => {
      useSettingsStore.setState({
        loaded: true,
        settings: { language: "zh-CN", languageMode: "system" } as never,
      })
    }, [])
    return null
  }
  try {
    render(
      <LightweightLocaleGate>
        <Hydrator />
        <FullMessagesGate>overlay ready</FullMessagesGate>
      </LightweightLocaleGate>
    )
    await screen.findByText("overlay ready")
    expect(loadMessages).toHaveBeenCalledTimes(1)
    expect(loadMessages).toHaveBeenCalledWith("zh-CN")
    expect(document.documentElement.lang).toBe("zh-CN")
  } finally {
    jest.restoreAllMocks()
  }
})

it("renders a public document while the settings row never loads", async () => {
  // `/status` and the OAuth callbacks: nothing loads the settings store, the
  // way a stranger's browser on the public status host never would.
  localStorage.clear()
  ;(loadMessages as jest.Mock).mockClear()
  useSettingsStore.setState({ loaded: false, settings: null })
  render(
    <PublicDocumentLocaleGate>
      <FullMessagesGate fallback={null}>status ready</FullMessagesGate>
    </PublicDocumentLocaleGate>
  )
  await screen.findByText("status ready")
  expect(useSettingsStore.getState().loaded).toBe(false)
  expect(loadMessages).toHaveBeenCalledTimes(1)
})

it("keeps the overlay shell waiting for settings, which public documents no longer use", async () => {
  ;(loadMessages as jest.Mock).mockClear()
  useSettingsStore.setState({ loaded: false, settings: null })
  render(
    <LightweightLocaleGate>
      <FullMessagesGate fallback={null}>overlay ready</FullMessagesGate>
    </LightweightLocaleGate>
  )
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.queryByText("overlay ready")).toBeNull()
  expect(loadMessages).not.toHaveBeenCalled()
})
