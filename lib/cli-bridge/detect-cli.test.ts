/**
 * @jest-environment jsdom
 */

import { satisfiesMinVersion as sharedVersionCheck } from "./minimum-version"
import { detectCli, satisfiesMinVersion } from "./detect-cli"

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
}))

jest.mock("@cognia/logging", () => ({
  loggers: { tray: { warn: jest.fn() } },
}))

import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/tauri"

const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
const mockIsTauri = isTauri as jest.MockedFunction<typeof isTauri>

beforeEach(() => {
  mockInvoke.mockReset()
  mockIsTauri.mockReset()
  mockIsTauri.mockReturnValue(true)
})

describe("detectCli", () => {
  it("returns the detection result from the native command", async () => {
    mockInvoke.mockResolvedValueOnce({
      available: true,
      version: "cognia 0.1.0",
      path: "/usr/local/bin/cognia",
    })
    const result = await detectCli("cognia")
    expect(mockInvoke).toHaveBeenCalledWith("detect_binary", {
      name: "cognia",
      versionArg: null,
    })
    expect(result).toEqual({
      available: true,
      version: "cognia 0.1.0",
      path: "/usr/local/bin/cognia",
      error: null,
    })
  })

  it("forwards a custom version arg", async () => {
    mockInvoke.mockResolvedValueOnce({ available: true, version: "1.0" })
    await detectCli("node", "-v")
    expect(mockInvoke).toHaveBeenCalledWith("detect_binary", {
      name: "node",
      versionArg: "-v",
    })
  })

  it("short-circuits to available:false error:web outside Tauri", async () => {
    mockIsTauri.mockReturnValue(false)
    const result = await detectCli("cognia")
    expect(result).toEqual({ available: false, version: null, path: null, error: "web" })
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("returns available:false when the IPC call throws", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("ipc down"))
    const result = await detectCli("cognia")
    expect(result.available).toBe(false)
    expect(result.error).toContain("ipc down")
  })
})

it("keeps the shared version check available to bridge consumers", () => {
  expect(satisfiesMinVersion).toBe(sharedVersionCheck)
})
