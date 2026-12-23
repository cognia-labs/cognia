/**
 * @jest-environment jsdom
 */

import { renderHook, waitFor, act } from "@testing-library/react"
import { useNetworkSnapshot } from "./use-network-snapshot"
import type { NetworkSnapshotV1 } from "@/lib/network/network-snapshot"
import { NETWORK_PROXY_APPLIED_EVENT } from "@/lib/network/proxy-events"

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

  it("drops a read that ends after a newer one: it describes the earlier network (D05)", async () => {
    const reads: ((connectionType: "wifi" | "cellular") => void)[] = []
    const loader = () =>
      new Promise<NetworkSnapshotV1>((resolve) => {
        reads.push((connectionType) =>
          resolve({
            schemaVersion: 1,
            capturedAt: 1,
            connected: true,
            reachability: "unknown",
            connectionType,
            metered: false,
            saveData: false,
            interfaces: [],
            activeTunnels: [],
            systemProxy: null,
          })
        )
      })
    const { result } = renderHook(() => useNetworkSnapshot({ loader }))
    await waitFor(() => expect(reads).toHaveLength(1))
    act(() => {
      window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
    })
    await waitFor(() => expect(reads).toHaveLength(2))

    await act(async () => reads[1]!("cellular"))
    await act(async () => reads[0]!("wifi"))
    expect(result.current.snapshot.connectionType).toBe("cellular")
  })

  it("keeps the last snapshot when a later read fails", async () => {
    let fail = false
    const loader = async (): Promise<NetworkSnapshotV1> => {
      if (fail) throw new Error("bridge gone")
      return {
        schemaVersion: 1,
        capturedAt: 1,
        connected: true,
        reachability: "unknown",
        connectionType: "wifi",
        metered: false,
        saveData: false,
        interfaces: [],
        activeTunnels: [],
        systemProxy: null,
      }
    }
    const { result } = renderHook(() => useNetworkSnapshot({ loader }))
    await waitFor(() => expect(result.current.loading).toBe(false))
    fail = true
    await act(() => result.current.refresh())
    expect(result.current.snapshot.connectionType).toBe("wifi")
  })
})
