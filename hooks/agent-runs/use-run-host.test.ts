/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { isCurrentPairing, readRunDetailFromHost, useRunHost } from "./use-run-host"

let mockPairing = 0
let mockProfile = "desktop"
let mockTarget: { call: jest.Mock } | null = null
const mockCall = jest.fn()
jest.mock("@/lib/tauri/transport-companion", () => ({
  getCompanionConfigGeneration: () => mockPairing,
}))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => mockProfile }))
jest.mock("@/lib/tauri", () => ({ transport: { call: (...args: unknown[]) => mockCall(...args) } }))
jest.mock("@/lib/tauri/transport-routing", () => ({
  getActiveRemoteTransport: () => mockTarget,
  subscribeActiveRemoteTransport: () => () => {},
}))

beforeEach(() => {
  mockPairing = 0
  mockProfile = "desktop"
  mockTarget = null
  mockCall.mockReset()
})

it.each([
  ["desktop", false],
  ["mobile-companion", true],
  ["cloud-companion", true],
])("a %s profile reads remotely: %s", (profile, remote) => {
  mockProfile = profile
  expect(renderHook(() => useRunHost()).result.current.remote).toBe(remote)
})

it("a desktop attached to another Host reads from that Host", async () => {
  mockTarget = { call: jest.fn().mockResolvedValue({ events: [] }) }
  const { result } = renderHook(() => useRunHost())
  expect(result.current).toMatchObject({ remote: true, target: mockTarget })
  await readRunDetailFromHost(result.current.target, { runId: "r", collaborationAfter: 3 })
  expect(mockTarget.call).toHaveBeenCalledWith("execution_run_detail", {
    runId: "r",
    collaborationAfter: 3,
  })
  expect(mockCall).not.toHaveBeenCalled()
})

it("follows a new pairing, and disowns the answer of the last one", async () => {
  const { result } = renderHook(() => useRunHost())
  const before = result.current.pairing
  mockPairing = 1
  act(() => void window.dispatchEvent(new Event("cognia:companion-config-changed")))
  expect(result.current.pairing).toBe(1)
  expect(isCurrentPairing(before)).toBe(false)
  expect(isCurrentPairing(1)).toBe(true)
  await readRunDetailFromHost(null, { runId: "r" })
  expect(mockCall).toHaveBeenCalledWith("execution_run_detail", { runId: "r" })
})
