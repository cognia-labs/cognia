/** @jest-environment jsdom */
import { getDevicePlatform } from "./device-platform"

afterEach(() => {
  delete (window as { Capacitor?: unknown }).Capacitor
})

describe("getDevicePlatform", () => {
  it("returns web when Capacitor is absent", () => {
    expect(getDevicePlatform()).toBe("web")
  })

  it("delegates to Capacitor.getPlatform when present", () => {
    ;(window as { Capacitor?: { getPlatform: () => string } }).Capacitor = {
      getPlatform: () => "ios",
    }
    expect(getDevicePlatform()).toBe("ios")
  })
})
