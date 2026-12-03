/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import type { CompanionDirectRoute, TransportTier } from "@/lib/tauri/transport-companion"

type TierHandler = (tier: TransportTier) => void

interface FakeTransport {
  onTierChange?: jest.Mock<() => void, [TierHandler]>
  getDirectRoute?: jest.Mock<Promise<CompanionDirectRoute>, []>
  emit: (tier: TransportTier) => void
}

function companionTransport(
  tier: TransportTier,
  direct: () => Promise<CompanionDirectRoute>
): FakeTransport {
  const handlers = new Set<TierHandler>()
  return {
    onTierChange: jest.fn((handler: TierHandler) => {
      handler(tier)
      handlers.add(handler)
      return () => handlers.delete(handler)
    }),
    getDirectRoute: jest.fn(direct),
    emit: (next) => {
      for (const handler of handlers) handler(next)
    },
  }
}

let mockTransport: FakeTransport = { emit: () => undefined }
const mockSwapHandlers = new Set<() => void>()
jest.mock("@/lib/tauri", () => ({
  get transport() {
    return mockTransport
  },
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  onTransportChange: (handler: () => void) => {
    mockSwapHandlers.add(handler)
    return () => mockSwapHandlers.delete(handler)
  },
}))

import { useCompanionRoute } from "./use-companion-route"

afterEach(() => {
  mockSwapHandlers.clear()
  mockTransport = { emit: () => undefined }
})

describe("useCompanionRoute", () => {
  it("reports the tier and the direct-route verdict of the companion transport", async () => {
    mockTransport = companionTransport("relay", async () => "relay-only")
    const { result } = renderHook(() => useCompanionRoute())
    expect(result.current.tier).toBe("relay")
    await waitFor(() => expect(result.current.direct).toBe("relay-only"))
  })

  it("reports nothing off a companion transport", () => {
    mockTransport = { emit: () => undefined }
    const { result } = renderHook(() => useCompanionRoute())
    expect(result.current).toMatchObject({ tier: null, direct: null })
  })

  it("does not subscribe while disabled", () => {
    mockTransport = companionTransport("ws-lan", async () => "direct")
    const { result } = renderHook(() => useCompanionRoute(false))
    expect(mockTransport.onTierChange).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ tier: null, direct: null })
  })

  it("follows a tier change and asks for the verdict again", async () => {
    mockTransport = companionTransport("offline", async () => "unreachable")
    const { result } = renderHook(() => useCompanionRoute())
    await waitFor(() => expect(result.current.direct).toBe("unreachable"))
    mockTransport.getDirectRoute!.mockResolvedValue("relay-only")
    act(() => mockTransport.emit("relay"))
    expect(result.current.tier).toBe("relay")
    await waitFor(() => expect(result.current.direct).toBe("relay-only"))
  })

  it("re-binds to the transport that pairing swapped in and drops the old one's answer", async () => {
    let answerOld: (route: CompanionDirectRoute) => void = () => undefined
    const old = companionTransport(
      "offline",
      () => new Promise<CompanionDirectRoute>((resolve) => (answerOld = resolve))
    )
    mockTransport = old
    const { result } = renderHook(() => useCompanionRoute())

    mockTransport = companionTransport("ws-lan", async () => "direct")
    act(() => {
      for (const handler of mockSwapHandlers) handler()
    })
    expect(result.current.tier).toBe("ws-lan")
    await waitFor(() => expect(result.current.direct).toBe("direct"))

    // The replaced instance answers late; its verdict is about another Host.
    await act(async () => answerOld("unreachable"))
    expect(result.current.direct).toBe("direct")
    act(() => old.emit("relay"))
    expect(result.current.tier).toBe("ws-lan")
  })

  it("asks again on refresh", async () => {
    mockTransport = companionTransport("relay", async () => "relay-only")
    const { result } = renderHook(() => useCompanionRoute())
    await waitFor(() => expect(result.current.direct).toBe("relay-only"))
    mockTransport.getDirectRoute!.mockResolvedValue("direct")
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.direct).toBe("direct"))
  })

  it("shows no verdict when the transport cannot answer", async () => {
    mockTransport = companionTransport("relay", async () => {
      throw new Error("bridge gone")
    })
    const { result } = renderHook(() => useCompanionRoute())
    await act(async () => undefined)
    expect(result.current.direct).toBeNull()
  })

  it("stops listening on unmount", () => {
    mockTransport = companionTransport("relay", async () => "relay-only")
    const { unmount } = renderHook(() => useCompanionRoute())
    unmount()
    expect(mockSwapHandlers.size).toBe(0)
  })
})
