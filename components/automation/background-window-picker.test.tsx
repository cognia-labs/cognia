jest.mock("@/lib/tauri", () => ({
  localTransport: { call: jest.fn() },
  isTauri: () => true,
}))
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => false,
  onBeforeRemoteTransportChange: jest.fn(),
}))
jest.mock("@/lib/automation/client", () => ({
  backgroundWindow: {
    onExpired: jest.requireActual("@/lib/automation/background-window").backgroundWindow.onExpired,
    slotLimit: jest.fn(async () => 1),
    supported: jest.fn(),
    list: jest.fn(),
    bind: jest.fn(),
    unbind: jest.fn(),
  },
  desktop: { listApps: jest.fn() },
}))

import { act, render, renderHook, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { localTransport } from "@/lib/tauri"
import { backgroundWindow as selections } from "@/lib/automation/background-window"
import { backgroundWindow, desktop, type WindowBinding } from "@/lib/automation/client"
import {
  BackgroundWindowPicker,
  useBackgroundWindowTargets,
  windowError,
} from "./background-window-picker"

const api = jest.mocked(backgroundWindow)
const scope = { source: "chat", sessionId: "conversation" } as const
const candidate = {
  candidateId: "b",
  windowNumber: 7,
  title: "Document B",
  bounds: { x: 10, y: 50, width: 400, height: 300 },
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(desktop.listApps).mockResolvedValue([
    { displayName: "Search", processId: 42, bundleId: null, path: null },
    { displayName: "Other", processId: 43, bundleId: null, path: null },
  ])
  api.list.mockResolvedValue([candidate])
  api.bind.mockResolvedValue({ appName: "Search", windowRef: "only-b" })
  api.unbind.mockResolvedValue(undefined)
})

it("retains only explicitly temporary window errors for retry", () => {
  const denial = (reason: string) => JSON.stringify({ code: "PERMISSION_DENIED", reason })
  expect(windowError(denial("Strict window temporarily unavailable"))).toBe(
    "temporarilyUnavailable"
  )
  expect(windowError(denial("Strict window operation unavailable"))).toBe("restricted")
  expect(windowError(denial("Strict window temporarily unavailable: private details"))).toBe(
    "permissionDenied"
  )
})

it("marks a single chat slot expired at ten minutes and leaves disconnect under user control", async () => {
  jest.useFakeTimers()
  const { result, unmount } = renderHook(() => useBackgroundWindowTargets(scope))
  try {
    jest.mocked(localTransport.call).mockResolvedValueOnce({ appName: "Search", windowRef: "b" })
    await act(async () => {
      await selections.bind(scope, "candidate")
      result.current.add("Document B")
    })
    const label = () => result.current.display(result.current.targets[0])
    act(() => jest.advanceTimersByTime(599_999))
    expect(label()).toBe("Document B")
    act(() => jest.advanceTimersByTime(1))
    expect(label()).toBe("Expired · Document B")
    expect(result.current.next).toBeUndefined()
    expect(api.unbind).not.toHaveBeenCalled()
    act(() => result.current.disconnect(scope))
    expect(result.current.next).toBe(scope)
    expect(api.unbind).toHaveBeenCalledWith(scope)
  } finally {
    unmount()
    await selections.unbind(scope)
    jest.useRealTimers()
  }
})

it("enumerates windows only on request, then binds the chosen opaque candidate", async () => {
  const onBound = jest.fn()
  const user = userEvent.setup()
  render(<BackgroundWindowPicker scope={scope} onBound={onBound} />)
  await screen.findByRole("option", { name: /Search/ })
  expect(api.list).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "List windows" }))
  expect(api.list).toHaveBeenCalledWith(scope, 42)
  await user.click(await screen.findByRole("button", { name: /Document B/ }))
  expect(api.bind).toHaveBeenCalledWith(scope, "b")
  expect(onBound).toHaveBeenCalledWith(
    { appName: "Search", windowRef: "only-b" },
    expect.stringContaining("#7 · Document B")
  )
})

it("disables indistinguishable candidates, clears the old list on app change and explains a denial", async () => {
  const user = userEvent.setup()
  api.list.mockResolvedValueOnce([candidate, { ...candidate, candidateId: "other" }])
  render(<BackgroundWindowPicker scope={scope} onBound={jest.fn()} />)
  await screen.findByRole("option", { name: /Search/ })
  await user.click(screen.getByRole("button", { name: "List windows" }))
  for (const item of await screen.findAllByRole("button", { name: /Document B/ }))
    expect(item).toBeDisabled()
  await user.selectOptions(screen.getByRole("combobox"), "43")
  expect(screen.queryByText(/Document B/)).toBeNull()
  api.list.mockRejectedValueOnce(JSON.stringify({ code: "PERMISSION_DENIED", reason: "secret" }))
  await user.click(screen.getByRole("button", { name: "List windows" }))
  expect(await screen.findByRole("alert")).toHaveTextContent(/permission/i)
  expect(screen.queryByText(/secret/)).toBeNull()
  expect(api.bind).not.toHaveBeenCalled()
})

it("withdraws an in-flight bind on dismissal and drops its late result", async () => {
  const user = userEvent.setup()
  let finish!: (binding: WindowBinding) => void
  api.bind.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    })
  )
  const onBound = jest.fn()
  const { unmount } = render(<BackgroundWindowPicker scope={scope} onBound={onBound} />)
  await screen.findByRole("option", { name: /Search/ })
  await user.click(screen.getByRole("button", { name: "List windows" }))
  await user.click(await screen.findByRole("button", { name: /Document B/ }))
  unmount()
  expect(api.unbind).toHaveBeenCalledWith(scope)
  await act(async () => finish({ appName: "Search", windowRef: "late" }))
  expect(onBound).not.toHaveBeenCalled()
})

it("discards late candidates when the next free slot changes within a session", async () => {
  const user = userEvent.setup()
  const onBound = jest.fn()
  let finish!: (rows: (typeof candidate)[]) => void
  api.list.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    })
  )
  const second = { ...scope, slot: 2 }
  const { rerender } = render(<BackgroundWindowPicker scope={second} onBound={onBound} />)
  await screen.findByRole("option", { name: /Search/ })
  await user.click(screen.getByRole("button", { name: "List windows" }))
  expect(api.list).toHaveBeenCalledWith(second, 42)
  rerender(<BackgroundWindowPicker scope={scope} onBound={onBound} />)
  await screen.findByRole("option", { name: /Search/ })
  await act(async () => finish([candidate]))
  expect(screen.queryByRole("button", { name: /Document B/ })).toBeNull()
  expect(api.unbind).not.toHaveBeenCalled()
  expect(api.bind).not.toHaveBeenCalled()
})
