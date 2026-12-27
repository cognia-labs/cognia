/** @jest-environment jsdom */
import { act, fireEvent, renderHook } from "@testing-library/react"

import { useGlobalShortcutRecorder } from "./use-global-shortcut-recorder"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

const toastErrorMock = jest.fn()
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

const store = {
  bind: jest.fn(),
  conflictFor: jest.fn(),
}
jest.mock("@/lib/shortcuts/registry", () => ({
  useShortcutStore: (selector: (state: typeof store) => unknown) => selector(store),
}))

const HELD = { "selection.copy": "alt+shift+1" }

async function press(init: KeyboardEventInit) {
  await act(async () => {
    fireEvent.keyDown(window, init)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  store.bind.mockResolvedValue({ ok: true })
  store.conflictFor.mockResolvedValue(null)
})

it("binds the recorded chord and leaves recording mode", async () => {
  const { result } = renderHook(() => useGlobalShortcutRecorder(HELD))
  act(() => result.current.start("selection.action:plug:one"))
  await press({ key: "r", code: "KeyR", altKey: true, shiftKey: true })
  expect(result.current.recorder).toMatchObject({ conflict: null })
  await act(() => result.current.save())
  expect(store.bind).toHaveBeenCalledWith(
    expect.objectContaining({ id: "selection.action:plug:one", scope: "global" })
  )
  expect(result.current.recorder).toBeNull()
})

it("refuses a chord that a stopped shortcut will claim again", async () => {
  const { result } = renderHook(() => useGlobalShortcutRecorder(HELD))
  act(() => result.current.start("selection.action:plug:one"))
  await press({ key: "!", code: "Digit1", altKey: true, shiftKey: true })
  expect(result.current.recorder?.conflict).toBe("selection.copy")
  await act(() => result.current.save())
  expect(store.bind).not.toHaveBeenCalled()
  expect(toastErrorMock).toHaveBeenCalledWith("conflictBlocked", expect.anything())
})

it("keeps recording and says why when the system refuses the chord", async () => {
  store.bind.mockResolvedValue({ ok: false, error: "taken by the system" })
  const { result } = renderHook(() => useGlobalShortcutRecorder())
  act(() => result.current.start("selection.copy"))
  await press({ key: "k", code: "KeyK", ctrlKey: true })
  await act(() => result.current.save())
  expect(toastErrorMock).toHaveBeenCalledWith("bindFailed", { description: "taken by the system" })
  expect(result.current.recorder?.id).toBe("selection.copy")
})
