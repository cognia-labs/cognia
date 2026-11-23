import { act, renderHook, waitFor } from "@testing-library/react"

import { __resetStartupHoldsForTesting, useStartupHolds } from "./use-startup-holds"

const mockGetStartupStatus = jest.fn()
const mockApplyStartupPolicy = jest.fn()
jest.mock("@/lib/tauri/recovery", () => ({
  getStartupStatus: (...args: unknown[]) => mockGetStartupStatus(...args),
  applyStartupPolicy: (...args: unknown[]) => mockApplyStartupPolicy(...args),
}))

const mockStartupVerdict = jest.fn()
let mockManagerReady = true
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => {
    if (!mockManagerReady) throw new Error("Plugin manager not initialized")
    return { startupVerdict: (...args: unknown[]) => mockStartupVerdict(...args) }
  },
}))

const status = (revision: number, state?: "pendingQuarantine" | "quarantined") => ({
  decision: {
    bootId: "boot-1",
    revision,
    mode: "normal",
    skipUserPlugins: false,
    plugins: [],
    replaysHeld: false,
  },
  policy: {
    revision,
    plugins: state
      ? { fault: { hold: { state, setAt: 1, entry: "automatic", reasonCode: "recovery.suspect" } } }
      : {},
    audit: [],
  },
  path: "/p/startup-policy.json",
})
const FAULT = { id: "fault", version: "1.0.0", source: "marketplace" }

describe("useStartupHolds", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    __resetStartupHoldsForTesting()
    mockManagerReady = true
    mockStartupVerdict.mockReturnValue({
      admitted: false,
      state: "pendingQuarantine",
      reasonCode: "recovery.suspect",
    })
  })

  it("reads the policy once for every consumer", async () => {
    mockGetStartupStatus.mockResolvedValue(status(3, "pendingQuarantine"))
    const first = renderHook(() => useStartupHolds())
    const second = renderHook(() => useStartupHolds())
    await waitFor(() => expect(first.result.current.available).toBe(true))
    expect(second.result.current.available).toBe(true)
    expect(mockGetStartupStatus).toHaveBeenCalledTimes(1)
    expect(first.result.current.viewFor(FAULT)).toMatchObject({
      heldNow: "pendingQuarantine",
      nextStart: "pendingQuarantine",
      actions: ["confirmQuarantine", "release"],
    })
    expect(mockStartupVerdict).toHaveBeenCalledWith({
      manifest: { id: "fault" },
      source: "marketplace",
    })
  })

  it("is unavailable off the desktop and admits when no manager runs", async () => {
    mockGetStartupStatus.mockResolvedValue(null)
    mockManagerReady = false
    const { result } = renderHook(() => useStartupHolds())
    await waitFor(() => expect(mockGetStartupStatus).toHaveBeenCalled())
    expect(result.current.available).toBe(false)
    expect(result.current.viewFor(FAULT).heldNow).toBeNull()
  })

  it("applies an action against the revision shown, then reads the policy again", async () => {
    mockGetStartupStatus
      .mockResolvedValueOnce(status(3, "pendingQuarantine"))
      .mockResolvedValueOnce(status(4, "quarantined"))
    mockApplyStartupPolicy.mockResolvedValue({ revision: 4 })
    const { result } = renderHook(() => useStartupHolds())
    await waitFor(() => expect(result.current.available).toBe(true))
    let ok = false
    await act(async () => {
      ok = await result.current.act("confirmQuarantine", FAULT)
    })
    expect(ok).toBe(true)
    expect(mockApplyStartupPolicy).toHaveBeenCalledWith(
      { action: "quarantine", pluginId: "fault", version: "1.0.0" },
      3
    )
    expect(result.current.viewFor(FAULT).nextStart).toBe("quarantined")
    expect(result.current.error).toBeNull()
  })

  it("reports a refused change and still re-reads the policy", async () => {
    mockGetStartupStatus.mockResolvedValue(status(3, "pendingQuarantine"))
    mockApplyStartupPolicy.mockRejectedValue("startup policy changed: expected revision 3, found 5")
    const { result } = renderHook(() => useStartupHolds())
    await waitFor(() => expect(result.current.available).toBe(true))
    await act(async () => {
      await result.current.act("release", FAULT)
    })
    expect(result.current.error).toContain("expected revision 3")
    expect(mockGetStartupStatus).toHaveBeenCalledTimes(2)
  })
})
