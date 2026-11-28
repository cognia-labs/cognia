/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

const capabilitiesMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  getRegionPickerCapabilities: () => capabilitiesMock(),
}))

import { useRegionPickerCapabilities } from "./use-region-picker-capabilities"

const supported = {
  supported: true,
  platform: "macos",
  screenRecording: "missing",
  accessibility: "granted",
  elementSnap: true,
}

beforeEach(() => {
  capabilitiesMock.mockReset()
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
