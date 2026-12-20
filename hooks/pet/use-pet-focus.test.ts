/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { usePetFocus } from "./use-pet-focus"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

const T0 = Date.parse("2026-12-04T12:00:00.000Z")
const HOUR = 3_600_000
const withFocus = (focusUntil: string | null): PetProfile =>
  ({ ...createDefaultProfile("acct", T0), focusUntil }) as PetProfile

describe("usePetFocus", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(T0)
  })
  afterEach(() => jest.useRealTimers())

  it("is idle without a recorded session", () => {
    const { result } = renderHook(() => usePetFocus(withFocus(null)))
    expect(result.current).toEqual({ focusing: false, focusUntil: null })
    const { result: none } = renderHook(() => usePetFocus(undefined))
    expect(none.current).toEqual({ focusing: false, focusUntil: null })
  })

  it("lifts on its own when the session ends", () => {
    const until = T0 + HOUR
    const { result } = renderHook(() => usePetFocus(withFocus(new Date(until).toISOString())))
    expect(result.current).toEqual({ focusing: true, focusUntil: until })
    act(() => {
      jest.advanceTimersByTime(HOUR - 1_000)
    })
    expect(result.current.focusing).toBe(true)
    act(() => {
      jest.advanceTimersByTime(2_000)
    })
    expect(result.current).toEqual({ focusing: false, focusUntil: null })
  })

  it("follows a session started and ended on the profile", () => {
    let profile = withFocus(null)
    const { result, rerender } = renderHook(() => usePetFocus(profile))
    profile = withFocus(new Date(T0 + HOUR).toISOString())
    rerender()
    expect(result.current.focusing).toBe(true)
    profile = withFocus(null)
    rerender()
    expect(result.current.focusing).toBe(false)
  })
})
