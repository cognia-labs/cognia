/**
 * @jest-environment jsdom
 */

import { renderHook, waitFor, act } from "@testing-library/react"
import { useNetworkSnapshot } from "./use-network-snapshot"
import type { NetworkSnapshotV1 } from "@/lib/network/network-snapshot"

describe("useNetworkSnapshot", () => {
  it("loads the unified snapshot and supports manual refresh", async () => {
    let calls = 0
    const loader = async (): Promise<NetworkSnapshotV1> => {
      calls += 1
      return {
        schemaVersion: 1,
        capturedAt: calls * 1000,
        connected: true,
        reachability: "online-verified",
        connectionType: "wifi",
        metered: false,
        saveData: false,
        interfaces: [],
        activeTunnels: [{ name: "utun4", kind: "tun" }],
        dnsServers: ["1.1.1.1"],
        systemProxy: null,
      }
    }

    const { result } = renderHook(() => useNetworkSnapshot({ loader }))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.snapshot.reachability).toBe("online-verified")
    expect(result.current.snapshot.activeTunnels).toHaveLength(1)

    await act(async () => {
      await result.current.refresh()
    })
    expect(calls).toBeGreaterThanOrEqual(2)
  })
})
