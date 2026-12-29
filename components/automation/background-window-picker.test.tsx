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
    frame: jest.fn(),
  },
  desktop: { listApps: jest.fn() },
}))
jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  getRegionPickerCapabilities: jest.fn(),
  listenRegionPickerCapabilities: jest.fn(async () => jest.fn()),
  pickWindowArea: jest.fn(),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { act, render, renderHook, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { localTransport } from "@/lib/tauri"
import { backgroundWindow as selections } from "@/lib/automation/background-window"
import { backgroundWindow, desktop, type WindowBinding } from "@/lib/automation/client"
import {
  getRegionPickerCapabilities,
  pickWindowArea,
  UNSUPPORTED_CAPABILITIES,
} from "@/lib/tauri/region-picker"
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
  jest.mocked(getRegionPickerCapabilities).mockResolvedValue(UNSUPPORTED_CAPABILITIES)
})

describe("framing an area", () => {
  const picked = {
    sessionId: "s1",
    area: { x: 120, y: 60, width: 40, height: 20 },
    processId: 7,
    window: { x: 100, y: 50, width: 400, height: 300 },
  }
  const targets = () => renderHook(() => useBackgroundWindowTargets(scope)).result

  it("is offered where there is a picker, also while it is switched off", async () => {
    jest.mocked(getRegionPickerCapabilities).mockResolvedValue({
      ...UNSUPPORTED_CAPABILITIES,
      platformSupported: true,
    })
    const result = targets()
    await waitFor(() => expect(result.current.canFrame).toBe(true))
  })

  it("is not offered without a picker", async () => {
    const result = targets()
    await act(async () => {})
    expect(result.current.canFrame).toBe(false)
  })

  it("sends what was framed and says it is in use", async () => {
    const result = targets()
    jest.mocked(pickWindowArea).mockResolvedValueOnce(picked)
    await act(async () => expect(await result.current.frame(scope)).toBe(true))
    expect(api.frame).toHaveBeenCalledWith(scope, picked)
    expect(toast.success).toHaveBeenCalledWith(
      "Area set. It applies until the window changes size."
    )
  })

  it("changes nothing when no area was framed", async () => {
    const result = targets()
    jest.mocked(pickWindowArea).mockResolvedValueOnce(null)
    await act(async () => expect(await result.current.frame(scope)).toBe(false))
    expect(api.frame).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    [{ code: "ELEMENT_NOT_FOUND" }, /another window/],
    [{ code: "USER_DECLINED" }, /declined/i],
  ])("says why an area was not taken (%j)", async (refusal, text) => {
    const result = targets()
    jest.mocked(pickWindowArea).mockResolvedValueOnce(picked)
    api.frame.mockRejectedValueOnce(JSON.stringify(refusal))
    await act(async () => expect(await result.current.frame(scope)).toBe(false))
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(text))
  })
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
