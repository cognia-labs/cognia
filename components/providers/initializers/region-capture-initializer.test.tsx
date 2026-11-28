/** @jest-environment jsdom */
import { act, render, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
const pushMock = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock }) }))

jest.mock("sonner", () => ({
  toast: { message: jest.fn(), error: jest.fn(), warning: jest.fn(), success: jest.fn() },
}))

const showMainWindowMock = jest.fn()
jest.mock("@/lib/tauri/overlay-windows", () => ({
  showMainWindow: (...args: unknown[]) => showMainWindowMock(...args),
}))

const repairMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  repairSelectionToolbarPermission: (...args: unknown[]) => repairMock(...args),
}))

const deliverMock = jest.fn()
const startCaptureMock = jest.fn()
jest.mock("@/lib/chat/desktop-region-delivery", () => ({
  CAPTURE_DESKTOP_REGION_COMMAND_ID: "chat.captureDesktopRegion",
  deliverRegionPickResult: (...args: unknown[]) => deliverMock(...args),
  startDesktopRegionCapture: () => startCaptureMock(),
}))

const listeners = new Map<string, (payload: unknown) => void>()
const capabilitiesMock = jest.fn()
const pendingMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  getRegionPickerCapabilities: () => capabilitiesMock(),
  pendingRegionPickerResults: () => pendingMock(),
  listenRegionPickerResult: async (handler: (payload: unknown) => void) => {
    listeners.set("result", handler)
    return () => listeners.delete("result")
  },
  listenRegionPickerEnded: async (handler: (payload: unknown) => void) => {
    listeners.set("ended", handler)
    return () => listeners.delete("ended")
  },
}))

import { toast } from "sonner"

import {
  __resetCommandRegistryForTesting,
  executeCommand,
  getCommand,
} from "@/lib/plugin/commands/registry"

import { RegionCaptureInitializer } from "./region-capture-initializer"

const supported = {
  supported: true,
  platform: "macos",
  screenRecording: "granted",
  accessibility: "granted",
  elementSnap: true,
}

beforeEach(() => {
  jest.clearAllMocks()
  listeners.clear()
  repairMock.mockResolvedValue(undefined)
  __resetCommandRegistryForTesting()
  capabilitiesMock.mockResolvedValue(supported)
  pendingMock.mockResolvedValue([])
  deliverMock.mockResolvedValue({ kind: "staged", sessionId: "chat-1" })
})

async function mounted() {
  const utils = render(<RegionCaptureInitializer />)
  await waitFor(() => expect(listeners.has("result") && listeners.has("ended")).toBe(true))
  await act(async () => {})
  return utils
}

describe("RegionCaptureInitializer", () => {
  it("registers the capture command where the picker exists and runs it", async () => {
    await mounted()
    expect(getCommand("chat.captureDesktopRegion")).toBeDefined()
    await act(async () => {
      await executeCommand("chat.captureDesktopRegion")
    })
    expect(startCaptureMock).toHaveBeenCalledTimes(1)
  })

  it("registers nothing where the picker is dormant", async () => {
    capabilitiesMock.mockResolvedValue({ ...supported, supported: false, platform: "linux" })
    await mounted()
    expect(getCommand("chat.captureDesktopRegion")).toBeUndefined()
  })

  it("unregisters the command when it unmounts", async () => {
    const { unmount } = await mounted()
    unmount()
    expect(getCommand("chat.captureDesktopRegion")).toBeUndefined()
  })

  it("delivers each result and brings the window forward", async () => {
    await mounted()
    await act(async () => listeners.get("result")!({ resultId: "r1", source: "shortcut" }))
    expect(deliverMock).toHaveBeenCalledWith("r1", expect.objectContaining({ navigateToChat: expect.any(Function) }))
    expect(showMainWindowMock).toHaveBeenCalled()
    deliverMock.mock.calls[0]![1].navigateToChat()
    expect(pushMock).toHaveBeenCalledWith("/")
  })

  it("catches up on results confirmed while it was not listening, once each", async () => {
    let finish: () => void = () => {}
    deliverMock.mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({ kind: "staged", sessionId: null })
      })
    )
    pendingMock.mockResolvedValue([{ resultId: "r1", source: "composer" }])
    await mounted()
    // The event for the same result races the catch-up read.
    await act(async () => listeners.get("result")!({ resultId: "r1", source: "composer" }))
    expect(deliverMock).toHaveBeenCalledTimes(1)
    await act(async () => finish())
  })

  it("offers to select again when the composer refuses the image", async () => {
    deliverMock.mockResolvedValue({ kind: "refused", sessionId: null })
    await mounted()
    await act(async () => listeners.get("result")!({ resultId: "r1", source: "composer" }))
    expect(toast.warning).toHaveBeenCalledWith("delivery.refused", expect.anything())
    const action = (toast.warning as jest.Mock).mock.calls[0]![1].action
    action.onClick()
    expect(startCaptureMock).toHaveBeenCalledTimes(1)
  })

  it("stays quiet about a result that is already gone", async () => {
    deliverMock.mockResolvedValue({ kind: "gone" })
    await mounted()
    await act(async () => listeners.get("result")!({ resultId: "r1", source: "composer" }))
    expect(showMainWindowMock).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("says so when a delivery fails", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    deliverMock.mockRejectedValue(new Error("ipc down"))
    await mounted()
    await act(async () => listeners.get("result")!({ resultId: "r1", source: "composer" }))
    expect(toast.error).toHaveBeenCalledWith("delivery.failed")
    warn.mockRestore()
  })

  describe("end notices", () => {
    const ended = (reason: string, error: unknown = null) =>
      act(async () =>
        listeners.get("ended")!({ sessionId: "s1", source: "composer", reason, error })
      )

    it("says nothing for a cancel", async () => {
      await mounted()
      await ended("cancelled")
      expect(toast.message).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    })

    it.each([
      ["killSwitch", "ended.killSwitch"],
      ["accountChanged", "ended.accountChanged"],
      ["displayChanged", "ended.displayChanged"],
      ["focusLost", "ended.focusLost"],
      ["timedOut", "ended.timedOut"],
    ])("explains a session closed by %s without raising the window", async (reason, key) => {
      await mounted()
      await ended(reason)
      expect(toast.message).toHaveBeenCalledWith(key)
      expect(showMainWindowMock).not.toHaveBeenCalled()
    })

    it("leads a missing permission to System Settings", async () => {
      await mounted()
      await ended("failed", { code: "permissionRequired", permission: "screenRecording" })
      expect(showMainWindowMock).toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalledWith("ended.screenRecording", expect.anything())
      ;(toast.error as jest.Mock).mock.calls[0]![1].action.onClick()
      expect(repairMock).toHaveBeenCalledWith("screenRecording")
    })

    it("reports a start refused before there was a session", async () => {
      await mounted()
      await act(async () =>
        listeners.get("ended")!({
          sessionId: null,
          source: "shortcut",
          reason: "failed",
          error: { code: "unsupported" },
        })
      )
      expect(toast.error).toHaveBeenCalledWith("ended.unsupported")
    })

    it("treats a busy picker as information and a failed capture as an error", async () => {
      await mounted()
      await ended("failed", { code: "busy" })
      expect(toast.message).toHaveBeenCalledWith("ended.busy")
      await ended("failed", { code: "captureFailed", message: "the overlay did not load" })
      expect(toast.error).toHaveBeenCalledWith("ended.captureFailed")
    })
  })
})
