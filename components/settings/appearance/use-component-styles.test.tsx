import { act, renderHook } from "@testing-library/react"
import { previewComponentStyles } from "@/lib/appearance/component-style-applier"
import { useSettingsStore } from "@/stores/settings"
import { useComponentStyles } from "./use-component-styles"
import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"

jest.mock("@/lib/appearance/component-style-applier", () => ({ previewComponentStyles: jest.fn() }))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: jest.requireActual("zustand").create(() => ({})),
}))

const save = jest.fn()
const store = (componentStyles: ComponentStyles) =>
  useSettingsStore.setState({ settings: { componentStyles }, save } as never)

const shown = () => jest.mocked(previewComponentStyles).mock.calls.at(-1)![0]
const card = (radiusScale: number): ComponentStyles => ({ card: { radiusScale } })
const show = () => renderHook(() => useComponentStyles())

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  store({})
  save.mockImplementation(async (patch: { componentStyles: ComponentStyles }) =>
    store(patch.componentStyles)
  )
})
afterEach(() => jest.useRealTimers())

it("shows a drag in the app without storing it, and stores it when it ends", async () => {
  const { result } = show()
  act(() => result.current.drag(card(1.4)))
  expect(shown()).toEqual(card(1.4))
  expect(result.current.styles).toEqual(card(1.4))
  expect(save).not.toHaveBeenCalled()
  expect(result.current.canUndo).toBe(false)

  await act(async () => result.current.apply(card(1.5), "card:radiusScale"))
  expect(save).toHaveBeenCalledWith({ componentStyles: card(1.5) })
  expect(result.current.styles).toEqual(card(1.5))
  // The app reads the store again once it is there.
  expect(shown()).toBeNull()
})

it("keeps showing a change until the store has it", async () => {
  let land = () => {}
  save.mockReturnValue(new Promise<void>((resolve) => (land = resolve)))
  const { result } = show()
  act(() => result.current.apply(card(2), "card:radiusScale"))
  expect(result.current.styles).toEqual(card(2))
  expect(shown()).toEqual(card(2))
  await act(async () => land())
  expect(shown()).toBeNull()
})

it("goes back one change at a time, a quick run of the same one counting once", async () => {
  const { result } = show()
  await act(async () => result.current.apply(card(1), "card:radiusScale"))
  jest.advanceTimersByTime(500)
  await act(async () => result.current.apply(card(1.05), "card:radiusScale"))
  jest.advanceTimersByTime(500)
  await act(async () => result.current.apply(card(1.1), "card:radiusScale"))
  jest.advanceTimersByTime(2000)
  await act(async () => result.current.apply(card(0), "card:radiusScale"))

  await act(async () => result.current.undo())
  expect(result.current.styles).toEqual(card(1.1))
  await act(async () => result.current.undo())
  expect(result.current.styles).toEqual({})
  expect(result.current.canUndo).toBe(false)
  save.mockClear()
  await act(async () => result.current.undo())
  expect(save).not.toHaveBeenCalled()
})

it("undoes from a notice made before the change was drawn", async () => {
  const { result } = show()
  const { apply, undo } = result.current
  await act(async () => apply(card(2), "card:radiusScale"))
  await act(async () => undo())
  expect(result.current.styles).toEqual({})
})

it("takes no step for a change that changes nothing", async () => {
  store(card(1))
  const { result } = show()
  act(() => result.current.drag(card(1.2)))
  await act(async () => result.current.apply(card(1), "card:radiusScale"))
  expect(result.current.styles).toEqual(card(1))
  expect(result.current.canUndo).toBe(false)
  expect(save).not.toHaveBeenCalled()
})

it("shows the components as they come, until something is changed", async () => {
  store(card(1))
  const { result } = show()
  act(() => result.current.setOriginal(true))
  expect(shown()).toEqual({})
  expect(result.current.shown).toEqual({})
  expect(result.current.styles).toEqual(card(1))
  act(() => result.current.drag(card(2)))
  expect(result.current.original).toBe(false)
  expect(shown()).toEqual(card(2))
})

it("gives the app back what is stored when the page is left", () => {
  const { result, unmount } = show()
  act(() => result.current.drag(card(2)))
  unmount()
  expect(shown()).toBeNull()
})

it("ignores what a component cannot store", () => {
  store({ card: { radiusScale: 9 }, gone: { elevation: "1" } } as ComponentStyles)
  expect(show().result.current.styles).toEqual(card(2))
})
