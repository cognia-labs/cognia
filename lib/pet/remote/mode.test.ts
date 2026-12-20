jest.mock("@/lib/platform/detect", () => ({ detectPlatform: jest.fn(() => "tauri") }))
jest.mock("@/lib/tauri/transport-routing", () => ({ isRemoteHostActive: jest.fn(() => false) }))

import { isPetRemoteShell } from "./mode"

describe("isPetRemoteShell", () => {
  it("is remote on every host but the desktop", () => {
    expect(isPetRemoteShell({ platform: "web" })).toBe(true)
    expect(isPetRemoteShell({ platform: "mobile" })).toBe(true)
  })

  it("is local on the desktop unless it drives a remote host", () => {
    expect(isPetRemoteShell({ platform: "tauri", remoteHostActive: () => false })).toBe(false)
    expect(isPetRemoteShell({ platform: "tauri", remoteHostActive: () => true })).toBe(true)
  })

  it("reads the environment by default", () => {
    expect(isPetRemoteShell()).toBe(false)
  })
})
