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

let mockMirrored = false
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockMirrored,
}))

let mockHostStatus: unknown = null
const mockUseHostStartupStatus = jest.fn((enabled: boolean) => ({
  status: enabled ? mockHostStatus : null,
  loaded: enabled,
  unavailable: null,
  error: null,
}))
jest.mock("@/hooks/recovery/use-host-startup-status", () => ({
  useHostStartupStatus: (enabled: boolean) => mockUseHostStartupStatus(enabled),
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
    mockMirrored = false
    mockHostStatus = null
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

  describe("on a paired client", () => {
    const hostDecision = {
      bootId: "",
      revision: 6,
      mode: "normal",
      skipUserPlugins: false,
      plugins: [{ pluginId: "fault", state: "pendingQuarantine", reasonCode: "recovery.suspect" }],
      replaysHeld: false,
    }
    const hostStatus = {
      revision: 6,
      untrusted: false,
      current: hostDecision,
      next: { ...hostDecision, plugins: [] },
      plugins: {
        fault: {
          state: "pendingQuarantine",
          setAt: 1,
          entry: "automatic",
          reasonCode: "recovery.suspect",
        },
      },
    }

    beforeEach(() => {
      mockMirrored = true
      mockGetStartupStatus.mockResolvedValue(null)
    })

    it("shows the Host's holds with no actions, from the decision the Host claimed", async () => {
      mockHostStatus = hostStatus
      const { result } = renderHook(() => useStartupHolds())
      // The desktop read settles to nothing off the desktop.
      await act(async () => {})
      expect(mockUseHostStartupStatus).toHaveBeenCalledWith(true)
      expect(result.current.available).toBe(true)
      expect(result.current.readOnly).toBe(true)
      expect(result.current.viewFor(FAULT)).toMatchObject({
        heldNow: "pendingQuarantine",
        nextStart: "pendingQuarantine",
        reasonCode: "recovery.suspect",
        actions: [],
      })
      // The mirror has no manager of its own to ask.
      expect(mockStartupVerdict).not.toHaveBeenCalled()
      expect(result.current.viewFor({ id: "other", source: "marketplace" })).toMatchObject({
        heldNow: null,
        nextStart: null,
      })
    })

    it("reads a boot-wide hold for user plugins only, and refuses every action", async () => {
      mockHostStatus = {
        ...hostStatus,
        current: {
          ...hostDecision,
          plugins: [],
          skipUserPlugins: true,
          skipUserPluginsReason: "safeBoot",
        },
        plugins: {},
      }
      const { result } = renderHook(() => useStartupHolds())
      // The desktop read settles to nothing off the desktop.
      await act(async () => {})
      expect(result.current.viewFor(FAULT)).toMatchObject({
        heldNow: "userPluginsHeld",
        skipReason: "safeBoot",
      })
      expect(result.current.viewFor({ id: "core", source: "builtin" }).heldNow).toBeNull()
      let ok = true
      await act(async () => {
        ok = await result.current.act("release", FAULT)
      })
      expect(ok).toBe(false)
      expect(mockApplyStartupPolicy).not.toHaveBeenCalled()
    })

    it("is unavailable until the Host answers", async () => {
      const { result } = renderHook(() => useStartupHolds())
      // The desktop read settles to nothing off the desktop.
      await act(async () => {})
      expect(result.current.available).toBe(false)
      expect(result.current.viewFor(FAULT).heldNow).toBeNull()
    })
  })
})
