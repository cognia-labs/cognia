import { renderHook, waitFor } from "@testing-library/react"

const isTauri = jest.fn(() => true)
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => isTauri() }))

const readTauriNativeOtlpExportStatus = jest.fn()
jest.mock("@/lib/logging/transports/tauri-fetch-shim", () => ({
  readTauriNativeOtlpExportStatus: () => readTauriNativeOtlpExportStatus(),
}))

import { useNativeOtlpExportStatus } from "./use-native-otlp-export-status"

describe("useNativeOtlpExportStatus", () => {
  beforeEach(() => {
    isTauri.mockReturnValue(true)
    readTauriNativeOtlpExportStatus.mockReset()
  })

  it("reports a release build without otel-export as not built", async () => {
    readTauriNativeOtlpExportStatus.mockResolvedValue({ built: false })
    const { result } = renderHook(() => useNativeOtlpExportStatus())
    expect(result.current).toBe("checking")
    await waitFor(() => expect(result.current).toBe("not-built"))
  })

  it("reports a build with the native exporter as built", async () => {
    readTauriNativeOtlpExportStatus.mockResolvedValue({ built: true })
    const { result } = renderHook(() => useNativeOtlpExportStatus())
    await waitFor(() => expect(result.current).toBe("built"))
  })

  it("is unavailable outside the desktop app and never asks a Host", () => {
    isTauri.mockReturnValue(false)
    const { result } = renderHook(() => useNativeOtlpExportStatus())
    expect(result.current).toBe("unavailable")
    expect(readTauriNativeOtlpExportStatus).not.toHaveBeenCalled()
  })

  it("says unknown rather than guessing when the Host cannot be asked", async () => {
    readTauriNativeOtlpExportStatus.mockRejectedValue(new Error("command not found"))
    const { result } = renderHook(() => useNativeOtlpExportStatus())
    await waitFor(() => expect(result.current).toBe("unknown"))
  })
})
