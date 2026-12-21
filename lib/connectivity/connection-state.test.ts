import { effectiveConnectionState } from "./connection-state"

describe("effectiveConnectionState", () => {
  it("preserves unauthenticated regardless of WAN tier or runtime state", () => {
    expect(effectiveConnectionState("unauthenticated", "relay", "connected")).toBe(
      "unauthenticated"
    )
  })

  it("promotes offline/reconnecting to connected on WAN tiers when runtime is healthy", () => {
    expect(effectiveConnectionState("offline", "relay", "connected")).toBe("connected")
    expect(effectiveConnectionState("reconnecting", "rtc-direct", null)).toBe("connected")
    expect(effectiveConnectionState("offline", "lan", "connected")).toBe("offline")
  })

  it("downgrades connected state while the companion runtime handshake is connecting or offline", () => {
    expect(effectiveConnectionState("connected", "lan", "connecting")).toBe("reconnecting")
    expect(effectiveConnectionState("offline", "rtc-relay", "offline")).toBe("offline")
  })
})
