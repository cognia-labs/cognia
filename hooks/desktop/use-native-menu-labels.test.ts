/**
 * @jest-environment jsdom
 */
import { renderHook, waitFor } from "@testing-library/react"

let locale = "en"
const translators: Record<string, (key: string) => string> = {
  en: (key) => `en:${key}`,
  "zh-CN": (key) => `zh:${key}`,
}
jest.mock("next-intl", () => ({ useTranslations: () => translators[locale] }))

const isTauri = jest.fn()
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauri() }))
const isMainAppWindow = jest.fn()
jest.mock("@/lib/platform/window-role", () => ({ isMainAppWindow: () => isMainAppWindow() }))
const emit = jest.fn()
jest.mock("@tauri-apps/api/event", () => ({ emit: (...args: unknown[]) => emit(...args) }))
const warn = jest.fn()
jest.mock("@cognia/logging", () => ({
  loggers: { ui: { warn: (...args: unknown[]) => warn(...args) } },
}))

import { useNativeMenuLabels } from "./use-native-menu-labels"

beforeEach(() => {
  jest.clearAllMocks()
  locale = "en"
  isTauri.mockReturnValue(true)
  isMainAppWindow.mockReturnValue(true)
  emit.mockResolvedValue(undefined)
})

test("sends the menu's text, and again when the language changes", async () => {
  const { rerender } = renderHook(() => useNativeMenuLabels())
  await waitFor(() => expect(emit).toHaveBeenCalledTimes(1))
  expect(emit).toHaveBeenLastCalledWith(
    "native-menu://labels",
    expect.objectContaining({
      "menu-file": "en:desktop.menu.file.label",
      "language-zh-cn": "en:desktop.menu.view.languageChinese",
      copy: "en:desktop.menu.edit.copy",
    })
  )

  locale = "zh-CN"
  rerender()
  await waitFor(() => expect(emit).toHaveBeenCalledTimes(2))
  expect(emit.mock.lastCall?.[1]).toMatchObject({ copy: "zh:desktop.menu.edit.copy" })
})

test.each([
  ["a browser", false, true],
  ["a secondary window", true, false],
])("sends nothing from %s", async (_name, tauri, main) => {
  isTauri.mockReturnValue(tauri)
  isMainAppWindow.mockReturnValue(main)
  renderHook(() => useNativeMenuLabels())
  await Promise.resolve()
  expect(emit).not.toHaveBeenCalled()
})

test("a menu that can not be reached is logged, not thrown", async () => {
  emit.mockRejectedValue(new Error("denied"))
  renderHook(() => useNativeMenuLabels())
  await waitFor(() =>
    expect(warn).toHaveBeenCalledWith("native menu labels not sent", { error: "denied" })
  )
})
