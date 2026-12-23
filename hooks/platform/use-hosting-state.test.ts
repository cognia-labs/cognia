/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

const hasCapabilityMock = jest.fn(() => true)
jest.mock("@/lib/platform/capabilities", () => ({
  hasCapability: (...args: unknown[]) => hasCapabilityMock(...(args as [])),
}))

const remoteActiveMock = jest.fn(() => false)
jest.mock("@/hooks/use-host-profile", () => ({
  useRemoteHostActive: () => remoteActiveMock(),
}))

const invokeMock = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { call: (...args: unknown[]) => invokeMock(...args) },
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
const nativeListeners = new Set<() => void>()
jest.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: () => void) => {
    if (event !== "host-mode://changed") throw new Error(`Unexpected event ${event}`)
    nativeListeners.add(handler)
    return () => nativeListeners.delete(handler)
  },
}))
jest.mock("@/lib/tauri/autostart", () => ({ setAutostart: jest.fn().mockResolvedValue(undefined) }))
jest.mock("@/lib/tauri/close-behavior", () => ({
  setCloseBehavior: jest.fn().mockResolvedValue(undefined),
}))

import { __resetTopicsForTesting, publishTopic } from "@/lib/runtime/topics"
import { __resetHostModeForTests } from "@/lib/tauri/host-mode"

import { useHostingState } from "./use-hosting-state"

beforeEach(() => {
  jest.clearAllMocks()
  hasCapabilityMock.mockReturnValue(true)
  remoteActiveMock.mockReturnValue(false)
  __resetHostModeForTests()
  __resetTopicsForTesting()
})

describe("useHostingState", () => {
  it("reads host mode on mount and reports hosting", async () => {
    invokeMock.mockResolvedValue({ enabled: true, bootHidden: false })
    const { result } = renderHook(() => useHostingState())
    expect(result.current.loaded).toBe(false)
    expect(result.current.state).toBe("off")
    await waitFor(() => expect(result.current.state).toBe("hosting"))
    expect(result.current.loaded).toBe(true)
    expect(hasCapabilityMock).toHaveBeenCalledWith("always-on")
    expect(invokeMock).toHaveBeenCalledWith("host_mode_get")
  })

  it("stands by while the desktop drives a remote host", async () => {
    remoteActiveMock.mockReturnValue(true)
    invokeMock.mockResolvedValue({ enabled: true, bootHidden: false })
    const { result } = renderHook(() => useHostingState())
    await waitFor(() => expect(result.current.state).toBe("standing-by"))
  })

  it("follows a change made through setEnabled", async () => {
    invokeMock.mockResolvedValueOnce({ enabled: false, bootHidden: false })
    const { result } = renderHook(() => useHostingState())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.state).toBe("off")
    invokeMock.mockResolvedValueOnce({ enabled: true, bootHidden: false })
    await act(async () => {
      await result.current.setEnabled(true)
    })
    expect(invokeMock).toHaveBeenCalledWith("host_mode_set", { enabled: true })
    expect(result.current.state).toBe("hosting")
  })

  it("never asks Rust on a shell without the capability", () => {
    hasCapabilityMock.mockReturnValue(false)
    const { result } = renderHook(() => useHostingState())
    expect(result.current.state).toBe("unsupported")
    expect(result.current.loaded).toBe(true)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("surfaces account lock, scheduler readiness, safe mode, and wake assertion failure (#9, #10)", async () => {
    invokeMock.mockResolvedValue({
      enabled: true,
      bootHidden: false,
      wakeAssertionActive: false,
      wakeAssertionError: "IOPMAssertionCreateWithName failed: -536870212",
    })
    // The account store publishes its lock; the hook never imports the store.
    publishTopic("account.locked", true)
    const { result } = renderHook(() => useHostingState())

    await waitFor(() => expect(result.current.effectiveStatus).toBe("hosting-blocked"))
    expect(result.current.blockers).toEqual([
      { kind: "account-locked" },
      {
        kind: "wake-assertion-unavailable",
        detail: "IOPMAssertionCreateWithName failed: -536870212",
      },
    ])

    act(() => {
      publishTopic("account.locked", false)
      publishTopic("scheduler.readiness", { initialized: false })
    })
    expect(result.current.effectiveStatus).toBe("hosting-blocked")
    expect(result.current.blockers.map((b) => b.kind)).toEqual([
      "execution-not-ready",
      "wake-assertion-unavailable",
    ])

    act(() => {
      publishTopic("scheduler.readiness", { initialized: true })
      publishTopic("recovery.boot", { allowed: false })
    })
    expect(result.current.effectiveStatus).toBe("hosting-degraded")
    expect(result.current.blockers.map((b) => b.kind)).toEqual([
      "recovery-safe-mode",
      "wake-assertion-unavailable",
    ])
  })

  it("reads the account as unlocked until the account store publishes its lock", async () => {
    invokeMock.mockResolvedValue({ enabled: true, bootHidden: false })
    publishTopic("scheduler.readiness", { initialized: true })
    const { result } = renderHook(() => useHostingState())
    await waitFor(() => expect(result.current.effectiveStatus).toBe("hosting"))
    expect(result.current.blockers).toEqual([])

    act(() => publishTopic("account.locked", true))
    expect(result.current.blockers).toEqual([{ kind: "account-locked" }])
  })

  it("shows starting until the scheduler first reports", async () => {
    invokeMock.mockResolvedValue({ enabled: true, bootHidden: false })
    const { result } = renderHook(() => useHostingState())
    await waitFor(() => expect(result.current.effectiveStatus).toBe("hosting-starting"))
    act(() => publishTopic("scheduler.readiness", { initialized: true }))
    expect(result.current.effectiveStatus).toBe("hosting")
  })

  it("follows a wake hold the OS drops while nobody touches the settings", async () => {
    publishTopic("scheduler.readiness", { initialized: true })
    const awake = { enabled: true, bootHidden: false, wakeAssertionActive: true }
    invokeMock.mockResolvedValue(awake)
    const { result, unmount } = renderHook(() => useHostingState())
    await waitFor(() => expect(result.current.effectiveStatus).toBe("hosting"))

    const lost = { ...awake, wakeAssertionActive: false, wakeAssertionError: "inhibitor exited" }
    invokeMock.mockResolvedValue(lost)
    act(() => nativeListeners.forEach((notify) => notify()))
    await waitFor(() => expect(result.current.effectiveStatus).toBe("hosting-degraded"))

    invokeMock.mockResolvedValue(awake)
    act(() => nativeListeners.forEach((notify) => notify()))
    await waitFor(() => expect(result.current.effectiveStatus).toBe("hosting"))

    unmount()
    await waitFor(() => expect(nativeListeners.size).toBe(0))
  })
})
