/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

let desktop = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => desktop }))

type Handler = (event: { payload: unknown }) => void
const live = new Map<string, Handler>()
let refuse: string | null = null
const listenMock = jest.fn(async (event: string, handler: Handler) => {
  if (event === refuse) throw new Error(`no ${event}`)
  live.set(event, handler)
  return () => {
    if (live.get(event) === handler) live.delete(event)
  }
})
jest.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: Handler) => listenMock(event, handler),
}))
jest.mock("@/lib/tauri/region-picker", () => ({
  listenRegionPickerCapabilities: (handler: (value: unknown) => void) =>
    listenMock("region-picker://capabilities", ({ payload }) => handler(payload)),
}))
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  listenSelectionControl: (event: string, handler: Handler) => listenMock(event, handler),
}))

import {
  useSelectionToolbarEvents,
  type SelectionToolbarEventHandlers,
} from "./use-selection-toolbar-events"

const NAMES = [
  "onListening",
  "onCandidate",
  "onDismiss",
  "onEscape",
  "onShortcut",
  "onCatalog",
  "onRegionPicker",
  "onAccepted",
  "onConsent",
  "onResult",
  "onExecution",
  "onOpened",
  "onSpeech",
] as const satisfies readonly (keyof SelectionToolbarEventHandlers)[]
const handlers = () =>
  Object.fromEntries(NAMES.map((name) => [name, jest.fn()])) as Record<
    (typeof NAMES)[number],
    jest.Mock
  >
const flush = () => act(async () => {})
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms))

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  live.clear()
  desktop = true
  refuse = null
})
afterEach(() => jest.useRealTimers())

it("hears everything, and only then says it is listening", async () => {
  const on = handlers()
  renderHook(() => useSelectionToolbarEvents(on))
  expect(on.onListening).not.toHaveBeenCalled()
  await flush()
  expect(on.onListening).toHaveBeenCalledTimes(1)

  for (const [event, name] of [
    ["selection://candidate", "onCandidate"],
    ["selection://dismiss", "onDismiss"],
    ["selection://escape", "onEscape"],
    ["selection://shortcut", "onShortcut"],
    ["selection://action-catalog", "onCatalog"],
    ["selection://accepted", "onAccepted"],
    ["selection://consent", "onConsent"],
    ["selection://result", "onResult"],
    ["selection://action-result", "onExecution"],
    ["selection://open-result-ack", "onOpened"],
    ["selection://speech", "onSpeech"],
  ] as const) {
    live.get(event)!({ payload: { from: event } })
    expect(on[name]).toHaveBeenCalledWith({ from: event })
  }
  live.get("region-picker://capabilities")!({ payload: { supported: true } })
  expect(on.onRegionPicker).toHaveBeenCalledWith(true)
})

it("keeps its listeners from one selection to the next, calling the newest handler", async () => {
  const first = handlers()
  const next = handlers()
  const { rerender } = renderHook((on) => useSelectionToolbarEvents(on), { initialProps: first })
  await flush()
  const attached = listenMock.mock.calls.length
  rerender(next)
  await flush()
  expect(listenMock).toHaveBeenCalledTimes(attached)
  live.get("selection://result")!({ payload: 1 })
  expect(first.onResult).not.toHaveBeenCalled()
  expect(next.onResult).toHaveBeenCalledWith(1)
})

it("attaches all of them again when one could not be, without leaving any behind", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  refuse = "selection://speech"
  const on = handlers()
  renderHook(() => useSelectionToolbarEvents(on))
  await flush()
  expect(warn).toHaveBeenCalled()
  expect(live.size).toBe(0)
  expect(on.onListening).not.toHaveBeenCalled()

  // Each wait is twice the one before.
  await pass(500)
  await pass(999)
  const tries = () => listenMock.mock.calls.filter(([event]) => event === refuse).length
  expect(tries()).toBe(2)
  await pass(1)
  expect(tries()).toBe(3)

  refuse = null
  await pass(2_000)
  expect(on.onListening).toHaveBeenCalledTimes(1)
  expect(live.size).toBe(12)
  warn.mockRestore()
})

it("lets go of what attaches after the window has gone", async () => {
  const on = handlers()
  const { unmount } = renderHook(() => useSelectionToolbarEvents(on))
  unmount()
  await flush()
  expect(live.size).toBe(0)
  expect(on.onListening).not.toHaveBeenCalled()
})

it("lets go of everything when the window goes", async () => {
  const { unmount } = renderHook(() => useSelectionToolbarEvents(handlers()))
  await flush()
  expect(live.size).toBe(12)
  unmount()
  await flush()
  expect(live.size).toBe(0)
})

it("does nothing outside the desktop app", async () => {
  desktop = false
  renderHook(() => useSelectionToolbarEvents(handlers()))
  await flush()
  expect(listenMock).not.toHaveBeenCalled()
})
