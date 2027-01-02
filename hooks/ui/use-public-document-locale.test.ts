/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { BOOT_LOCALE_STORAGE_KEY } from "@/lib/i18n/locale-preference"
import { usePublicDocumentLocale } from "./use-public-document-locale"

function browserLanguages(languages: string[]) {
  return jest.spyOn(navigator, "languages", "get").mockReturnValue(languages)
}

afterEach(() => {
  localStorage.clear()
  jest.restoreAllMocks()
  document.documentElement.lang = ""
})

it("reads the preference the app mirrored into this browser", () => {
  browserLanguages(["en-US"])
  localStorage.setItem(
    BOOT_LOCALE_STORAGE_KEY,
    JSON.stringify({ language: "zh-CN", languageMode: "manual" })
  )
  const { result } = renderHook(() => usePublicDocumentLocale())
  expect(result.current).toEqual({ locale: "zh-CN", ready: true })
  expect(document.documentElement.lang).toBe("zh-CN")
})

it("falls back to the browser's languages, and follows them in system mode", () => {
  const languages = browserLanguages(["zh-TW", "en"])
  const { result } = renderHook(() => usePublicDocumentLocale())
  expect(result.current).toEqual({ locale: "zh-CN", ready: true })
  languages.mockReturnValue(["en-GB"])
  act(() => {
    window.dispatchEvent(new Event("languagechange"))
  })
  expect(result.current.locale).toBe("en")
})

it("keeps a manual choice when the browser's languages change", () => {
  const languages = browserLanguages(["en"])
  localStorage.setItem(
    BOOT_LOCALE_STORAGE_KEY,
    JSON.stringify({ language: "en", languageMode: "manual" })
  )
  const { result } = renderHook(() => usePublicDocumentLocale())
  languages.mockReturnValue(["zh-CN"])
  act(() => {
    window.dispatchEvent(new Event("languagechange"))
  })
  expect(result.current.locale).toBe("en")
})

it("does not load the settings store", () => {
  // The store brings the plugin message bus and the settings database code,
  // which the public share and status pages must not download.
  let storeLoaded = false
  jest.isolateModules(() => {
    jest.doMock("@/stores/settings", () => {
      storeLoaded = true
      return {}
    })
    jest.requireActual("./use-public-document-locale")
  })
  // doMock outlives isolateModules; later tests need the real module.
  jest.dontMock("@/stores/settings")
  expect(storeLoaded).toBe(false)
})

it("follows a main window locale change and its removal while visible", () => {
  browserLanguages(["en-US"])
  const { result } = renderHook(() => usePublicDocumentLocale())
  act(() => {
    localStorage.setItem(
      BOOT_LOCALE_STORAGE_KEY,
      JSON.stringify({ language: "zh-CN", languageMode: "manual" })
    )
    window.dispatchEvent(new StorageEvent("storage", { key: "other" }))
  })
  expect(result.current.locale).toBe("en")
  act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key: BOOT_LOCALE_STORAGE_KEY }))
  })
  expect(result.current.locale).toBe("zh-CN")
  act(() => {
    localStorage.removeItem(BOOT_LOCALE_STORAGE_KEY)
    window.dispatchEvent(new StorageEvent("storage", { key: BOOT_LOCALE_STORAGE_KEY }))
  })
  expect(result.current.locale).toBe("en")
})
