/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

const capabilitiesMock = jest.fn()
let onChange: ((capabilities: unknown) => void) | null = null
const unlistenMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  getRegionPickerCapabilities: () => capabilitiesMock(),
  listenRegionPickerCapabilities: async (handler: (capabilities: unknown) => void) => {
    onChange = handler
    return unlistenMock
  },
}))

import { useRegionPickerCapabilities } from "./use-region-picker-capabilities"

const supported = {
  supported: true,
  platform: "macos",
  platformSupported: true,
  screenRecording: "missing",
  accessibility: "granted",
  elementSnap: true,
  rollout: {
    enabled: true,
    elementSnap: true,
    defaults: { enabled: false, elementSnap: false },
    preferences: { enabled: true, elementSnap: true },
  },
}

beforeEach(() => {
  capabilitiesMock.mockReset()
  unlistenMock.mockReset()
  onChange = null
})

it("reads the capabilities once mounted", async () => {
  capabilitiesMock.mockResolvedValue(supported)
  const { result } = renderHook(() => useRegionPickerCapabilities())
  expect(result.current).toBeNull()
  await waitFor(() => expect(result.current).toEqual(supported))
})

it("reads again when the window regains focus, after a permission grant", async () => {
  capabilitiesMock.mockResolvedValue(supported)
  const { result } = renderHook(() => useRegionPickerCapabilities())
  await waitFor(() => expect(result.current?.screenRecording).toBe("missing"))
  capabilitiesMock.mockResolvedValue({ ...supported, screenRecording: "granted" })
  await act(async () => {
    window.dispatchEvent(new Event("focus"))
  })
  await waitFor(() => expect(result.current?.screenRecording).toBe("granted"))
})

it("asks nothing when disabled (off the desktop)", () => {
  const { result } = renderHook(() => useRegionPickerCapabilities(false))
  expect(result.current).toBeNull()
  expect(capabilitiesMock).not.toHaveBeenCalled()
})

it("follows the Settings switches as they change, and stops listening on unmount", async () => {
  capabilitiesMock.mockResolvedValue(supported)
  const { result, unmount } = renderHook(() => useRegionPickerCapabilities())
  await waitFor(() => expect(result.current?.supported).toBe(true))
  await waitFor(() => expect(onChange).not.toBeNull())
  act(() => {
    onChange!({ ...supported, supported: false, rollout: { ...supported.rollout, enabled: false } })
  })
  expect(result.current?.supported).toBe(false)
  expect(result.current?.platformSupported).toBe(true)
  unmount()
  expect(unlistenMock).toHaveBeenCalledTimes(1)
})
