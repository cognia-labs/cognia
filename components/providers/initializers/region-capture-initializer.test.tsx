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
  listenRegionPickerCapabilities: async (handler: (payload: unknown) => void) => {
    listeners.set("capabilities", handler)
    return () => listeners.delete("capabilities")
  },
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
import { useAccountStore } from "@/stores/account/account-store"

import {
  FIXTURE_CHECKS,
  REGION_PICKER_SETTINGS_HREF,
  RegionCaptureInitializer,
  reportFixture,
} from "./region-capture-initializer"

const supported = {
  supported: true,
  platform: "macos",
  platformSupported: true,
  screenRecording: "granted",
  accessibility: "granted",
  elementSnap: true,
  rollout: {
    enabled: true,
    elementSnap: true,
    defaults: { enabled: false, elementSnap: false },
    preferences: { enabled: true, elementSnap: true },
  },
}

/** macOS before the switch is turned on: the platform default. */
const switchedOff = {
  ...supported,
  supported: false,
  elementSnap: false,
  rollout: { ...supported.rollout, enabled: false, elementSnap: false, preferences: {} },
}

beforeEach(() => {
  jest.clearAllMocks()
  listeners.clear()
  useAccountStore.setState({ unlockedAccountId: "acct-1", accountRevision: 1, locked: false })
  repairMock.mockResolvedValue(undefined)
  __resetCommandRegistryForTesting()
  capabilitiesMock.mockResolvedValue(supported)
  pendingMock.mockResolvedValue([])
  deliverMock.mockResolvedValue({ kind: "staged", sessionId: "chat-1" })
})

async function mounted() {
  const utils = render(<RegionCaptureInitializer />)
  await waitFor(() =>
    expect(listeners.has("result") && listeners.has("ended") && listeners.has("capabilities")).toBe(
      true
    )
  )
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
    capabilitiesMock.mockResolvedValue({
      ...switchedOff,
      platform: "linux",
      platformSupported: false,
    })
    await mounted()
    expect(getCommand("chat.captureDesktopRegion")).toBeUndefined()
  })

  it("follows the Settings switch: registered when turned on, gone when turned off", async () => {
    capabilitiesMock.mockResolvedValue(switchedOff)
    await mounted()
    expect(getCommand("chat.captureDesktopRegion")).toBeUndefined()
    await act(async () => listeners.get("capabilities")!(supported))
    expect(getCommand("chat.captureDesktopRegion")).toBeDefined()
    await act(async () => listeners.get("capabilities")!(switchedOff))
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
    expect(deliverMock).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ navigateToChat: expect.any(Function) })
    )
    expect(showMainWindowMock).toHaveBeenCalled()
    deliverMock.mock.calls[0]![1].navigateToChat()
    expect(pushMock).toHaveBeenCalledWith("/")
  })

  it("shows the hand-test fixture's verdict in development builds", async () => {
    expect(FIXTURE_CHECKS).toBe(true)
    await mounted()
    await act(async () => listeners.get("result")!({ resultId: "r1", source: "shortcut" }))
    const { onFixtureReport } = deliverMock.mock.calls[0]![1]
    onFixtureReport({
      verdict: "pass",
      scale: 1,
      cardX: 0,
      cardY: 0,
      mismatches: { border: 0, background: 0, barcode: 0, checker: 0, black: 0, gray: 0 },
      colorDrift: null,
      clippedSides: [],
    })
    expect(toast.success).toHaveBeenCalledWith("fixture.pass", undefined)
  })

  it("never reads captures back in production builds", () => {
    const previous = process.env.NODE_ENV
    Object.assign(process.env, { NODE_ENV: "production" })
    try {
      jest.isolateModules(() => {
        const production = jest.requireActual<typeof import("./region-capture-initializer")>(
          "./region-capture-initializer"
        )
        expect(production.FIXTURE_CHECKS).toBe(false)
      })
    } finally {
      Object.assign(process.env, { NODE_ENV: previous })
    }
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

  it("ignores stale delivery completion after an account switch (#02)", async () => {
    let release!: (outcome: unknown) => void
    deliverMock.mockImplementationOnce(
      (_id: string, deps: { isOwnerActive?: () => boolean }) =>
        new Promise((resolve) => {
          release = (outcome) => {
            expect(deps.isOwnerActive?.()).toBe(false)
            resolve(outcome)
          }
        })
    )
    await mounted()
    act(() => {
      listeners.get("result")!({ resultId: "r-cross", source: "shortcut" })
    })
    await waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(1))
    await act(async () => {
      useAccountStore.setState({ unlockedAccountId: "acct-2", accountRevision: 2, locked: false })
    })
    await act(async () => {
      release({ kind: "refused", sessionId: "chat-2" })
      await Promise.resolve()
    })
    expect(showMainWindowMock).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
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
      ["disabled", "ended.disabled"],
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

    it("leads a start refused by the switch to the switch", async () => {
      await mounted()
      await act(async () =>
        listeners.get("ended")!({
          sessionId: null,
          source: "shortcut",
          reason: "failed",
          error: { code: "disabled" },
        })
      )
      expect(toast.message).toHaveBeenCalledWith("ended.disabled", expect.anything())
      expect(toast.error).not.toHaveBeenCalled()
      ;(toast.message as jest.Mock).mock.calls[0]![1].action.onClick()
      expect(showMainWindowMock).toHaveBeenCalled()
      expect(pushMock).toHaveBeenCalledWith(REGION_PICKER_SETTINGS_HREF)
      expect(REGION_PICKER_SETTINGS_HREF).toBe("/settings?section=desktop&focus=region-picker")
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

describe("reportFixture", () => {
  const t = (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${JSON.stringify(values)}` : key
  const exact = { border: 0, background: 0, barcode: 0, checker: 0, black: 0, gray: 0 }
  const base = { scale: 1, cardX: 4, cardY: 6, mismatches: exact, colorDrift: 12, clippedSides: [] }

  beforeEach(() => jest.clearAllMocks())

  it("passes with the card's place, and the swatch drift as a note", () => {
    reportFixture({ ...base, verdict: "pass" }, t)
    expect(toast.success).toHaveBeenCalledWith('fixture.pass:{"x":4,"y":6}', {
      description: 'fixture.colorDrift:{"drift":12}',
    })
  })

  it("counts the differing pixels of a failed card", () => {
    reportFixture(
      { ...base, verdict: "fail", mismatches: { ...exact, checker: 40, background: 2 } },
      t
    )
    expect(toast.error).toHaveBeenCalledWith('fixture.fail:{"count":42}', expect.anything())
  })

  it("names the scale of a scaled capture and the cut sides of a clipped one", () => {
    reportFixture({ ...base, verdict: "scaled", scale: 0.5, mismatches: null, colorDrift: null }, t)
    expect(toast.error).toHaveBeenCalledWith('fixture.scaled:{"scale":0.5}')
    reportFixture(
      { ...base, verdict: "clipped", clippedSides: ["right", "bottom"], colorDrift: null },
      t
    )
    expect(toast.warning).toHaveBeenCalledWith(
      'fixture.clipped:{"sides":"fixture.side.right, fixture.side.bottom"}',
      undefined
    )
  })
})
