/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

const emitToMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@tauri-apps/api/event", () => ({ emitTo: (...args: unknown[]) => emitToMock(...args) }))

const currentMock = jest.fn()
const chordsMock = jest.fn()
const regionMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  getCurrentSelectionCandidate: () => currentMock(),
  getRegionPickerCapabilitiesFromToolbar: () => regionMock(),
  listShortcutChords: () => chordsMock(),
}))
const prefs = new Map<string, unknown>()
jest.mock("@/lib/tauri/store", () => ({ getPref: async (key: string) => prefs.get(key) ?? null }))

import { useSelectionCandidate } from "./use-selection-candidate"

const candidate = (id: string, more: object = {}) => ({
  id,
  text: `text of ${id}`,
  sourceApp: "TextEdit",
  origin: "accessibility",
  capturedAt: 1,
  truncated: false,
  editable: false,
  replaceCapability: "none",
  ...more,
})
const setup = (locale = "en") => renderHook(() => useSelectionCandidate(locale))
type View = ReturnType<typeof setup>
const sync = (view: View, onReplaced: () => void = () => {}) =>
  act(async () => view.result.current.sync(onReplaced))
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  jest.clearAllMocks()
  prefs.clear()
  currentMock.mockResolvedValue(candidate("one"))
  chordsMock.mockResolvedValue({ "selection.copy": "alt+1" })
  regionMock.mockResolvedValue({ supported: true })
})

it("arrives together with everything its buttons depend on", async () => {
  prefs.set("selectionToolbar.translateLocale", "ja")
  prefs.set("selectionToolbar.contextualActions", false)
  const view = setup()
  expect(view.result.current).toMatchObject({
    candidate: null,
    preferences: null,
    pluginActions: null,
    regionPicker: null,
  })
  await sync(view)
  expect(view.result.current.candidate?.id).toBe("one")
  expect(view.result.current.preferences).toMatchObject({
    chords: { "selection.copy": "alt+1" },
    targetLocale: "ja",
    contextualEnabled: false,
  })
  expect(view.result.current.regionPicker).toBe(true)
})

it("reads the preferences again for the next selection", async () => {
  const view = setup()
  await sync(view)
  prefs.set("selectionToolbar.translateLocale", "de")
  currentMock.mockResolvedValue(candidate("two"))
  await sync(view)
  expect(view.result.current.preferences?.targetLocale).toBe("de")
})

it("offers the selection even when the chords cannot be read", async () => {
  chordsMock.mockRejectedValue(new Error("no registry"))
  const view = setup()
  await sync(view)
  expect(view.result.current.candidate?.id).toBe("one")
  expect(view.result.current.preferences?.chords).toEqual({})
})

it("replaces a selection once, and leaves the same one alone", async () => {
  const view = setup()
  const replaced = jest.fn()
  await sync(view, replaced)
  const first = view.result.current.candidate
  await sync(view, replaced)
  expect(replaced).toHaveBeenCalledTimes(1)
  expect(view.result.current.candidate).toBe(first)
  currentMock.mockResolvedValue(candidate("two"))
  await sync(view, replaced)
  expect(replaced).toHaveBeenCalledTimes(2)
  expect(view.result.current.candidate?.id).toBe("two")
})

it("keeps the plugin actions between selections and asks only for newer ones (ST83)", async () => {
  const view = setup()
  await sync(view)
  expect(emitToMock).toHaveBeenLastCalledWith("main", "selection://action-catalog-request", {
    revision: null,
  })
  const actions = [{ id: "acme:tidy" }]
  act(() => view.result.current.setCatalog({ revision: "r1", actions } as never))
  act(() => view.result.current.clear())
  currentMock.mockResolvedValue(candidate("two"))
  await sync(view)
  expect(view.result.current.pluginActions).toBe(actions)
  expect(emitToMock).toHaveBeenLastCalledWith("main", "selection://action-catalog-request", {
    revision: "r1",
  })
})

it("does not bring back a selection dismissed while it was being read (ST31)", async () => {
  const slow = deferred<unknown>()
  currentMock.mockReturnValue(slow.promise)
  const view = setup()
  const replaced = jest.fn()
  await sync(view, replaced)
  act(() => view.result.current.clear())
  await act(async () => slow.resolve(candidate("one")))
  expect(view.result.current.candidate).toBeNull()
  expect(replaced).not.toHaveBeenCalled()
})

it("never lets a slow read overtake a newer one", async () => {
  const slow = deferred<unknown>()
  currentMock.mockReturnValueOnce(slow.promise).mockResolvedValue(candidate("two"))
  const view = setup()
  await sync(view)
  await sync(view)
  expect(currentMock).toHaveBeenCalledTimes(1)
  await act(async () => slow.resolve(candidate("one")))
  expect(view.result.current.candidate?.id).toBe("two")
})

it("goes on reading after a read that failed", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  currentMock.mockRejectedValueOnce(new Error("ipc"))
  const view = setup()
  await sync(view)
  expect(warn).toHaveBeenCalled()
  await sync(view)
  expect(view.result.current.candidate?.id).toBe("one")
  warn.mockRestore()
})

describe("the chord that summoned it", () => {
  const chord = (id: string) => ({ candidateId: id, shortcutId: "selection.copy" })

  it("comes with the selection", async () => {
    currentMock.mockResolvedValue(candidate("one", { activationShortcut: "selection.copy" }))
    const view = setup()
    await sync(view)
    expect(view.result.current.shortcut).toEqual(chord("one"))
  })

  it("may be announced before the selection has been read", async () => {
    const view = setup()
    act(() => view.result.current.setShortcut(chord("one")))
    expect(view.result.current.shortcut).toBeNull()
    await sync(view)
    expect(view.result.current.shortcut).toEqual(chord("one"))
  })

  it("comes with a second read of the same selection", async () => {
    const view = setup()
    await sync(view)
    currentMock.mockResolvedValue(candidate("one", { activationShortcut: "selection.copy" }))
    await sync(view)
    expect(view.result.current.shortcut).toEqual(chord("one"))
  })

  it("never acts on another selection", async () => {
    const view = setup()
    await sync(view)
    act(() => view.result.current.setShortcut(chord("gone")))
    expect(view.result.current.shortcut).toBeNull()
    currentMock.mockResolvedValue(candidate("two"))
    await sync(view)
    expect(view.result.current.shortcut).toBeNull()
  })
})
