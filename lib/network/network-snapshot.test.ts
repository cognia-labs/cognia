/**
 * @jest-environment jsdom
 */

import {
  gatherNetworkSnapshot,
  isBrowserOffline,
  isBrowserOnline,
  isConnectionMetered,
  resolveReachability,
} from "./network-snapshot"

describe("network-snapshot", () => {
  it("resolves 3-state reachability accurately", () => {
    expect(resolveReachability(false, true)).toBe("offline")
    expect(resolveReachability(true, true)).toBe("online-verified")
    expect(resolveReachability(true, false)).toBe("online-degraded")
    expect(resolveReachability(true, null)).toBe("unknown")
  })

  it("detects metered connections across cellular, saveData, and slow-2g", () => {
    expect(isConnectionMetered("cellular", null)).toBe(true)
    expect(isConnectionMetered("wifi", { saveData: true })).toBe(true)
    expect(isConnectionMetered("wifi", { effectiveType: "2g" })).toBe(true)
    expect(isConnectionMetered("wifi", { effectiveType: "4g", saveData: false })).toBe(false)
  })

  it("exposes synchronous online/offline helpers", () => {
    expect(isBrowserOffline()).toBe(!isBrowserOnline())
  })

  it("gathers a unified snapshot combining status and native counters", async () => {
    const snap = await gatherNetworkSnapshot({
      probeOk: true,
      statusReader: async () => ({ connected: true, connectionType: "unknown" }),
      countersReader: async () => ({
        interfaces: [
          { name: "en0", rxBytes: 100, txBytes: 50, kind: "wifi", ipv4: ["192.168.1.55"] },
        ],
        activeTunnels: [{ name: "utun4", kind: "tun", ipv4: ["198.18.0.1"] }],
        dnsServers: ["1.1.1.1"],
        systemProxy: null,
      }),
    })
    expect(snap.schemaVersion).toBe(1)
    expect(snap.connected).toBe(true)
    expect(snap.reachability).toBe("online-verified")
    expect(snap.connectionType).toBe("wifi")
    expect(snap.activeTunnels).toHaveLength(1)
    expect(snap.dnsServers).toEqual(["1.1.1.1"])
  })
})
