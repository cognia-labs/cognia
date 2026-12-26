/** @jest-environment node */
import type { HostProfile } from "@/lib/platform/capabilities"

import {
  HOST_RUNTIME_DEVICE_ID,
  ownsProxiedToolCall,
  type ProxiedToolCall,
} from "./tool-call-owner"

const phoneCall: ProxiedToolCall = { remoteExecutionContext: { originDeviceId: "phone-a" } }
const hostPluginCall: ProxiedToolCall = { ...phoneCall, runsOnHost: true }
const hostTurnCall: ProxiedToolCall = {
  remoteExecutionContext: { originDeviceId: HOST_RUNTIME_DEVICE_ID },
}
const localCall: ProxiedToolCall = {}

const owns = (call: ProxiedToolCall, profile: HostProfile, fromRemoteHost = false) =>
  ownsProxiedToolCall(call, { profile, fromRemoteHost })

describe("ownsProxiedToolCall", () => {
  it.each<[string, HostProfile, boolean]>([
    ["a server Host", "headless", false],
    ["a desktop Host", "desktop", false],
  ])("leaves a paired device's own tools to the device on %s", (_name, profile, remote) => {
    expect(owns(phoneCall, profile, remote)).toBe(false)
    expect(owns(hostPluginCall, profile, remote)).toBe(true)
  })

  it.each<[string, HostProfile, boolean]>([
    ["a phone", "mobile-companion", false],
    ["a paired web page", "cloud-companion", false],
    ["a desktop that drives another Host", "desktop", true],
  ])("runs the turn's own tools, and never the Host's, on %s", (_name, profile, remote) => {
    expect(owns(phoneCall, profile, remote)).toBe(true)
    expect(owns(hostPluginCall, profile, remote)).toBe(false)
  })

  it("leaves the Host's own turns to the Host", () => {
    expect(owns(hostTurnCall, "headless")).toBe(true)
    expect(owns(localCall, "headless")).toBe(true)
    expect(owns(localCall, "desktop")).toBe(true)
    expect(owns(localCall, "web-standalone")).toBe(true)
    expect(owns(localCall, "mobile-companion")).toBe(false)
    expect(owns(localCall, "cloud-companion")).toBe(false)
    expect(owns(localCall, "desktop", true)).toBe(false)
  })
})
