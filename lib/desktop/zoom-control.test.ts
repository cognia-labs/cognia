/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

const applyZoom = jest.fn()
jest.mock("@/lib/tauri/webview-zoom", () => ({
  ...jest.requireActual("@/lib/tauri/webview-zoom"),
  applyZoom: (level: number) => applyZoom(level),
}))

const save = jest.fn()
jest.mock("@/stores/settings", () => {
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return {
    useSettingsStore: create(() => ({
      settings: { webviewZoom: 1 },
      save: (patch: unknown) => save(patch),
    })),
  }
})

const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (message: string) => toastError(message) } }))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string, vars: Record<string, string>) =>
    `${key}:${vars.level}`,
}))

import { useSettingsStore } from "@/stores/settings"
import {
  __resetZoomControlForTesting,
  followSavedZoom,
  stepZoom,
  useZoomLevel,
} from "./zoom-control"

/** A webview that answers each `setZoom` when told to. */
function slowWebview() {
  const answers: Array<{ level: number; accept: () => void; refuse: () => void }> = []
  applyZoom.mockImplementation(
    (level: number) =>
      new Promise((resolve, reject) => {
        answers.push({
          level,
          accept: () => resolve(level),
          refuse: () => reject(new Error("denied")),
        })
      })
  )
  return answers
}

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  __resetZoomControlForTesting()
  applyZoom.mockImplementation(async (level: number) => level)
  save.mockImplementation(async (patch: { webviewZoom: number }) => {
    useSettingsStore.setState({ settings: patch as never })
  })
  useSettingsStore.setState({ settings: { webviewZoom: 1 } as never })
})

afterEach(() => {
  jest.useRealTimers()
})

test("steps in a burst all count, and only the last one is saved", async () => {
  await act(async () => {
    void stepZoom("in")
    void stepZoom("in")
    void stepZoom("in")
  })
  expect(applyZoom).toHaveBeenLastCalledWith(1.3)
  expect(save).not.toHaveBeenCalled()
  await act(() => jest.advanceTimersByTimeAsync(500))
  expect(save.mock.calls).toEqual([[{ webviewZoom: 1.3 }]])
})

test("the webview gets one request at a time, and then the newest", async () => {
  const answers = slowWebview()
  await act(async () => void stepZoom("in"))
  await act(async () => {
    void stepZoom("in")
    void stepZoom("in")
  })
  expect(answers.map((a) => a.level)).toEqual([1.1])
  await act(async () => answers[0].accept())
  expect(answers.map((a) => a.level)).toEqual([1.1, 1.3])
})

test("a step before the last one is saved counts from it, not from the saved row", async () => {
  await act(async () => stepZoom("in"))
  await act(async () => stepZoom("out"))
  expect(applyZoom).toHaveBeenLastCalledWith(1)
})

test("a refused level is neither shown nor saved, and says so", async () => {
  const { result } = renderHook(() => useZoomLevel())
  const answers = slowWebview()
  await act(async () => void stepZoom("in"))
  expect(result.current).toBe(1.1)
  await act(async () => answers[0].refuse())
  expect(result.current).toBe(1)
  await act(() => jest.advanceTimersByTimeAsync(500))
  expect(save).not.toHaveBeenCalled()
  expect(toastError).toHaveBeenCalledWith("zoomFailed:100%")
})

test("stops at the end of the range and resets to 100%", async () => {
  useSettingsStore.setState({ settings: { webviewZoom: 2 } as never })
  await act(async () => stepZoom("in"))
  expect(applyZoom).toHaveBeenLastCalledWith(2)
  await act(async () => stepZoom("reset"))
  expect(applyZoom).toHaveBeenLastCalledWith(1)
})

test("a level that can not be saved stays on screen", async () => {
  save.mockRejectedValue(new Error("disk full"))
  const { result } = renderHook(() => useZoomLevel())
  await act(async () => stepZoom("in"))
  await act(() => jest.advanceTimersByTimeAsync(500))
  expect(result.current).toBe(1.1)
})

describe("followSavedZoom", () => {
  test("applies a level something else saved, once", async () => {
    await act(async () => followSavedZoom(1.5))
    await act(async () => followSavedZoom(1.5))
    expect(applyZoom.mock.calls).toEqual([[1.5]])
  })

  // The settings row still says the old level while a step is on its way to it.
  test("leaves a step that is not saved yet alone", async () => {
    await act(async () => stepZoom("in"))
    await act(async () => followSavedZoom(1))
    expect(applyZoom.mock.calls).toEqual([[1.1]])
  })

  test("a refused saved level does not throw", async () => {
    applyZoom.mockRejectedValue(new Error("denied"))
    await expect(followSavedZoom(1.5)).resolves.toBeUndefined()
  })
})
