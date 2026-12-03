/** @jest-environment jsdom */
import { useContext } from "react"
import { render, screen } from "@testing-library/react"

const mockProviders: Array<{
  locale: string
  messages: Record<string, unknown>
  timeZone: string
}> = []
jest.mock("next-intl", () => {
  const React = jest.requireActual("react")
  const Context = React.createContext("en")
  return {
    NextIntlClientProvider: (props: {
      locale: string
      messages: Record<string, unknown>
      timeZone: string
      children: React.ReactNode
    }) => {
      mockProviders.push(props)
      return <Context.Provider value={props.locale}>{props.children}</Context.Provider>
    },
    useLocale: () => React.useContext(Context),
    useTimeZone: () => "UTC",
    useTranslations: () => (key: string) => key,
  }
})
jest.mock("@/i18n/messages", () => ({
  startupMessages: { en: { loading: {} }, "zh-CN": { loading: {} } },
  loadMessages: jest.fn(async () => ({ greeting: "ready" })),
}))
jest.mock("@/components/ui/loading-states", () => ({
  PageLoading: () => <div role="status">loading</div>,
}))

import { startupMessages, loadMessages } from "@/i18n/messages"
import { BOOT_LOCALE_STORAGE_KEY } from "@/lib/i18n/locale-preference"
import { PublicDocumentLocaleGate } from "./public-document-locale-gate"
import { FullMessagesGate, LocaleReadyContext } from "./full-messages-gate"

function ReadyProbe() {
  return <span data-testid="ready">{String(useContext(LocaleReadyContext))}</span>
}

afterEach(() => {
  localStorage.clear()
  mockProviders.length = 0
  jest.mocked(loadMessages).mockClear()
})

it("is ready from the boot locale alone", () => {
  localStorage.setItem(
    BOOT_LOCALE_STORAGE_KEY,
    JSON.stringify({ language: "zh-CN", languageMode: "manual" })
  )
  render(
    <PublicDocumentLocaleGate>
      <ReadyProbe />
    </PublicDocumentLocaleGate>
  )
  expect(screen.getByTestId("ready")).toHaveTextContent("true")
  expect(mockProviders.at(-1)?.locale).toBe("zh-CN")
  expect(mockProviders.at(-1)?.messages).toBe(startupMessages["zh-CN"])
})

it("formats in the device's zone instead of waiting for a profile", () => {
  render(<PublicDocumentLocaleGate>status</PublicDocumentLocaleGate>)
  expect(mockProviders.at(-1)?.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
})

it("renders its document with the full catalog and no settings store", async () => {
  // The share viewer, `/status` and the OAuth returns: nothing loads the
  // settings row, the way a stranger's browser on the public host never would.
  render(
    <PublicDocumentLocaleGate>
      <FullMessagesGate fallback={null}>status ready</FullMessagesGate>
    </PublicDocumentLocaleGate>
  )
  await screen.findByText("status ready")
  expect(loadMessages).toHaveBeenCalledTimes(1)
})

it("loads nothing that reads settings", () => {
  let storeLoaded = false
  jest.isolateModules(() => {
    jest.doMock("@/stores/settings", () => {
      storeLoaded = true
      return {}
    })
    jest.requireActual("./public-document-locale-gate")
  })
  // doMock outlives isolateModules; later tests need the real module.
  jest.dontMock("@/stores/settings")
  expect(storeLoaded).toBe(false)
})
