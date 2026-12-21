import { renderHook, act } from "@testing-library/react"
import type { PetVisualState } from "@cognia/plugin-contract/types/pet/index"
import {
  ATTENTION_QUIESCE_MS,
  QUIESCE_MS,
  QUIESCE_MS_LOW_POWER,
} from "@/lib/pet/animation/idle-quiescence"
import { useIdleQuiescence } from "./use-idle-quiescence"

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

describe("useIdleQuiescence", () => {
  it("quiesces after the delay while idle", () => {
    const { result } = renderHook(() => useIdleQuiescence("idle", null, false))
    expect(result.current).toBe(false)
    act(() => jest.advanceTimersByTime(QUIESCE_MS + 10))
    expect(result.current).toBe(true)
  })

  it("never quiesces a state that ends on its own", () => {
    const { result } = renderHook(() => useIdleQuiescence("thinking", null, false))
    act(() => jest.advanceTimersByTime(ATTENTION_QUIESCE_MS * 2))
    expect(result.current).toBe(false)
  })

  it("holds a waiting face still after the longer dwell", () => {
    const { result } = renderHook(() => useIdleQuiescence("waiting", null, false))
    act(() => jest.advanceTimersByTime(QUIESCE_MS + 10))
    expect(result.current).toBe(false)
    act(() => jest.advanceTimersByTime(ATTENTION_QUIESCE_MS))
    expect(result.current).toBe(true)
  })

  it("never quiesces while a one-shot plays", () => {
    const { result } = renderHook(() => useIdleQuiescence("idle", "wave", false))
    act(() => jest.advanceTimersByTime(QUIESCE_MS + 10))
    expect(result.current).toBe(false)
  })

  it("resets when the state changes after quiescing", () => {
    const { result, rerender } = renderHook(
      ({ s }: { s: PetVisualState }) => useIdleQuiescence(s, null, false),
      { initialProps: { s: "idle" as PetVisualState } }
    )
    act(() => jest.advanceTimersByTime(QUIESCE_MS + 10))
    expect(result.current).toBe(true)
    rerender({ s: "thinking" })
    expect(result.current).toBe(false)
  })

  it("starts a fresh idle interval after an interaction wakes a resting pet", () => {
    const { result, rerender } = renderHook(
      ({ s }: { s: PetVisualState }) => useIdleQuiescence(s, null, false),
      { initialProps: { s: "idle" as PetVisualState } }
    )
    act(() => jest.advanceTimersByTime(QUIESCE_MS))
    expect(result.current).toBe(true)
    rerender({ s: "interacting" })
    rerender({ s: "idle" })
    expect(result.current).toBe(false)
    act(() => jest.advanceTimersByTime(QUIESCE_MS))
    expect(result.current).toBe(true)
  })

  it("does not freeze a long walk or a held pet even when the face is idle", () => {
    const { result, rerender } = renderHook(
      (active: boolean) => useIdleQuiescence("idle", null, true, active),
      { initialProps: true }
    )
    act(() => jest.advanceTimersByTime(QUIESCE_MS_LOW_POWER * 3))
    expect(result.current).toBe(false)
    rerender(false)
    act(() => jest.advanceTimersByTime(QUIESCE_MS_LOW_POWER))
    expect(result.current).toBe(true)
    rerender(true)
    expect(result.current).toBe(false)
  })

  it("uses the shorter low-power delay", () => {
    const { result } = renderHook(() => useIdleQuiescence("idle", null, true))
    act(() => jest.advanceTimersByTime(QUIESCE_MS_LOW_POWER + 10))
    expect(result.current).toBe(true)
  })
})
