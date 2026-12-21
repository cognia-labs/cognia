import { effectiveConnectionState } from "./connection-state"

describe("effectiveConnectionState", () => {
  it("lets an open WAN tier stand in for the closed event socket", () => {
    for (const tier of ["relay", "rtc-direct", "rtc-relay"] as const) {
      expect(effectiveConnectionState("offline", tier)).toBe("connected")
      expect(effectiveConnectionState("reconnecting", tier)).toBe("connected")
    }
  })

  it("keeps the raw state otherwise, and never masks a revoked device", () => {
    expect(effectiveConnectionState("offline", "offline")).toBe("offline")
    expect(effectiveConnectionState("offline", null)).toBe("offline")
    expect(effectiveConnectionState("offline", "ws-lan", "online")).toBe("offline")
    expect(effectiveConnectionState("reconnecting", "ws-lan")).toBe("reconnecting")
    expect(effectiveConnectionState("connected", "ws-lan")).toBe("connected")
    expect(effectiveConnectionState("unauthenticated", "relay")).toBe("unauthenticated")
    expect(effectiveConnectionState("unauthenticated", "relay", "online")).toBe("unauthenticated")
  })

  it("downgrades a transport-level connected state while the companion runtime snapshot is connecting or offline", () => {
    expect(effectiveConnectionState("offline", "relay", "connecting")).toBe("reconnecting")
    expect(effectiveConnectionState("offline", "rtc-direct", "connecting")).toBe("reconnecting")
    expect(effectiveConnectionState("connected", "ws-lan", "connecting")).toBe("reconnecting")
    expect(effectiveConnectionState("offline", "relay", "offline")).toBe("offline")
    expect(effectiveConnectionState("offline", "rtc-relay", "offline")).toBe("offline")
    expect(effectiveConnectionState("offline", "relay", "online")).toBe("connected")
  })
})
