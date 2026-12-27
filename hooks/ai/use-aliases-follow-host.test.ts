/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

import { detectPlatform } from "@/lib/platform/detect"
import { setRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"

import { useAliasesFollowHost } from "./use-aliases-follow-host"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "mobile"),
}))

it("changes when the phone joins a Host and when it leaves", () => {
  expect(detectPlatform()).toBe("mobile")
  const { result } = renderHook(() => useAliasesFollowHost())
  expect(result.current).toBe(false)

  const offline = { vaultState: "unavailable", connectionState: "offline" } as const
  act(() =>
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "mobile", hostKind: "desktop" },
      ...offline,
    })
  )
  expect(result.current).toBe(true)

  act(() => setRuntimeSnapshot({ target: null, ...offline }))
  expect(result.current).toBe(false)
})
