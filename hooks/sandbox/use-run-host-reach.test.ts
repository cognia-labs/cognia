/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

let mockOnline = true
let mockTell = () => {}
jest.mock("@/lib/chat/session-host-binding", () => ({
  subscribeSessionHostTarget: (listener: () => void) => {
    mockTell = listener
    return () => undefined
  },
  sessionHostLiveState: () => ({ online: mockOnline }),
}))
let mockActive: object = { kind: "local" }
jest.mock("@/lib/task-workspace/origin", () => ({
  captureTaskWorkspaceOrigin: () => mockActive,
  sameTaskWorkspaceOrigin: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
}))

import { useRunHostReach } from "./use-run-host-reach"

const mini = { kind: "remote", hostId: "mini" } as const

it("follows the Host in use, and always reaches this device", () => {
  mockActive = { kind: "local" }
  mockOnline = false
  const { result } = renderHook(() => useRunHostReach())
  expect(result.current).toEqual({ origin: { kind: "local" }, reach: "ok" })
  mockActive = mini
  act(() => mockTell())
  expect(result.current).toEqual({ origin: mini, reach: "unreachable" })
  mockOnline = true
  act(() => mockTell())
  expect(result.current).toEqual({ origin: mini, reach: "ok" })
})

it("says when the asked Host is not the one in use", () => {
  mockActive = { kind: "local" }
  const { result } = renderHook(() => useRunHostReach(mini))
  expect(result.current).toEqual({ origin: mini, reach: "elsewhere" })
})
