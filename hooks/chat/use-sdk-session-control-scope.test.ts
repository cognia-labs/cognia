/**
 * @jest-environment jsdom
 */

let mockSessionStatus = "idle"
let mockRuntime = "claude-agent-sdk"
jest.mock("@/stores/chat", () => ({
  useSessionStatus: (sessionId: string | null) => (sessionId === "s1" ? mockSessionStatus : "idle"),
  useChatStore: (sel: (s: unknown) => unknown) =>
    sel({
      lastSendBySession: {
        s1: { options: { execution: { hostRef: "desktop-sidecar", runtimeAdapter: mockRuntime } } },
      },
    }),
}))

const mockHostProfile = jest.fn((): string => "desktop")
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () => mockHostProfile(),
}))

import { act, renderHook } from "@testing-library/react"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  isSdkSessionBusy,
  useSdkControlRefreshLifecycle,
  useSdkSessionControlScope,
} from "./use-sdk-session-control-scope"

beforeEach(() => {
  jest.clearAllMocks()
  mockSessionStatus = "idle"
  mockRuntime = "claude-agent-sdk"
  mockHostProfile.mockReturnValue("desktop")
  __resetRuntimeSnapshotForTesting()
})

describe("useSdkSessionControlScope", () => {
  it("classifies streaming and awaiting_approval as busy", () => {
    expect(isSdkSessionBusy("streaming")).toBe(true)
    expect(isSdkSessionBusy("awaiting_approval")).toBe(true)
    expect(isSdkSessionBusy("idle")).toBe(false)
    expect(isSdkSessionBusy(undefined)).toBe(false)
  })

  it("disables controls on a negotiated host that omits claude_sidecar_status", () => {
    setRuntimeSnapshot({
      target: null,
      vaultState: "unlocked",
      connectionState: "online",
      host: { compatible: true, operations: ["agent_send"], grants: [] },
    })
    const { result } = renderHook(() => useSdkSessionControlScope("s1", "anthropic"))
    expect(result.current.enabled).toBe(false)
    expect(result.current.scope).toBeNull()
  })

  it("caches unsupported probes within a scope and resets when runtime changes", async () => {
    const invoke = jest.fn().mockRejectedValue(new Error("unsupported"))
    const onSuccess = jest.fn()
    const onError = jest.fn()

    const { result, rerender } = renderHook(() => useSdkSessionControlScope("s1", "custom"))
    act(() => {
      result.current.beginRequest().probe("m", invoke, onSuccess, onError)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)

    // Second call in the same scope is skipped because "m" was cached as unsupported.
    act(() => {
      result.current.beginRequest().probe("m", invoke, onSuccess, onError)
    })
    expect(invoke).toHaveBeenCalledTimes(1)

    // Switching runtime resets the scope and re-probes.
    mockRuntime = "ai-sdk"
    invoke.mockResolvedValue("ok")
    rerender()
    act(() => {
      result.current.beginRequest().probe("m", invoke, onSuccess, onError)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(onSuccess).toHaveBeenCalledWith("ok")
  })

  it("triggers refresh on mount and on busy -> idle transition", () => {
    const refresh = jest.fn()
    const { rerender } = renderHook(
      ({ status }: { status: string }) =>
        useSdkControlRefreshLifecycle(true, "s1", status, refresh),
      { initialProps: { status: "streaming" } }
    )
    expect(refresh).toHaveBeenCalledTimes(1)
    rerender({ status: "idle" })
    expect(refresh).toHaveBeenCalledTimes(2)
  })
})
