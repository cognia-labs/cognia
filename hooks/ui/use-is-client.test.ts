/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"
import { NOOP_SUBSCRIBE, useIsClient } from "./use-is-client"

describe("useIsClient", () => {
  it("returns true in a browser/jsdom environment", () => {
    const { result } = renderHook(() => useIsClient())
    expect(result.current).toBe(true)
  })

  it("exposes a stable no-op unsubscribe function", () => {
    const unsubscribe = NOOP_SUBSCRIBE()
    expect(typeof unsubscribe).toBe("function")
    expect(() => unsubscribe()).not.toThrow()
  })
})
