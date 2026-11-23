/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import type { StartupDecision, StartupStatus } from "@cognia/logging/startup-policy"

import {
  __resetStartupPolicyForTesting,
  recordClaimedStartupDecision,
  useStartupPolicy,
} from "./use-startup-policy"

const mockGetStartupStatus = jest.fn()
const mockApplyStartupPolicy = jest.fn()
const mockResetStartupPolicy = jest.fn()
jest.mock("@/lib/tauri/recovery", () => ({
  getStartupStatus: (...args: unknown[]) => mockGetStartupStatus(...args),
  applyStartupPolicy: (...args: unknown[]) => mockApplyStartupPolicy(...args),
  resetStartupPolicy: (...args: unknown[]) => mockResetStartupPolicy(...args),
}))

const DECISION: StartupDecision = {
  bootId: "boot-1",
  revision: 3,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}

const status = (revision: number): StartupStatus => ({
  decision: { ...DECISION, revision },
  policy: { revision, plugins: {}, audit: [] },
  path: "/p/startup-policy.json",
})

describe("useStartupPolicy", () => {
  beforeEach(() => {
    __resetStartupPolicyForTesting()
    jest.clearAllMocks()
    mockGetStartupStatus.mockResolvedValue(status(3))
    mockApplyStartupPolicy.mockResolvedValue(undefined)
    mockResetStartupPolicy.mockResolvedValue(undefined)
  })

  it("shares one read between every surface", async () => {
    const first = renderHook(() => useStartupPolicy())
    const second = renderHook(() => useStartupPolicy())
    await waitFor(() => expect(first.result.current.available).toBe(true))
    expect(second.result.current.status?.policy?.revision).toBe(3)
    expect(mockGetStartupStatus).toHaveBeenCalledTimes(1)
  })

  it("is unavailable where there is no policy", async () => {
    mockGetStartupStatus.mockResolvedValue(null)
    const { result } = renderHook(() => useStartupPolicy())
    await waitFor(() => expect(mockGetStartupStatus).toHaveBeenCalled())
    expect(result.current.available).toBe(false)
  })

  it("applies against the revision shown, then reads the policy again", async () => {
    const { result } = renderHook(() => useStartupPolicy())
    await waitFor(() => expect(result.current.available).toBe(true))
    mockGetStartupStatus.mockResolvedValue(status(4))

    let applied = false
    await act(async () => {
      applied = await result.current.apply({ action: "leaveSafeBoot" })
    })

    expect(applied).toBe(true)
    expect(mockApplyStartupPolicy).toHaveBeenCalledWith({ action: "leaveSafeBoot" }, 3)
    expect(result.current.status?.policy?.revision).toBe(4)
    expect(result.current.error).toBeNull()
  })

  it("reports a refused change and still shows the policy as it is", async () => {
    const { result } = renderHook(() => useStartupPolicy())
    await waitFor(() => expect(result.current.available).toBe(true))
    mockApplyStartupPolicy.mockRejectedValue("revision conflict")
    mockGetStartupStatus.mockResolvedValue(status(5))

    let applied = true
    await act(async () => {
      applied = await result.current.apply({ action: "resumeReplays" })
    })

    expect(applied).toBe(false)
    expect(result.current.error).toBe("revision conflict")
    expect(result.current.status?.policy?.revision).toBe(5)
  })

  it("moves an untrusted policy aside", async () => {
    const { result } = renderHook(() => useStartupPolicy())
    await waitFor(() => expect(result.current.available).toBe(true))
    await act(async () => {
      await result.current.reset()
    })
    expect(mockResetStartupPolicy).toHaveBeenCalledTimes(1)
    expect(mockGetStartupStatus).toHaveBeenCalledTimes(2)
  })

  it("keeps the decision this start claimed apart from the policy now", async () => {
    const { result } = renderHook(() => useStartupPolicy())
    await waitFor(() => expect(result.current.available).toBe(true))
    expect(result.current.claimed).toBeNull()

    const claimed = {
      ...DECISION,
      skipUserPlugins: true,
      skipUserPluginsReason: "safeBoot" as const,
    }
    act(() => recordClaimedStartupDecision(claimed))
    expect(result.current.claimed).toBe(claimed)

    // A later read of the policy never replaces what this start acted on.
    await act(async () => {
      await result.current.apply({ action: "leaveSafeBoot" })
    })
    expect(result.current.claimed).toBe(claimed)
  })
})
