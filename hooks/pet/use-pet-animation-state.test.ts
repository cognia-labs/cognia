import { act, renderHook } from "@testing-library/react"
import { usePetAnimationState } from "./use-pet-animation-state"
import { usePetStore } from "@/stores/pet/pet-store"

function resetStore() {
  usePetStore.getState().reset()
}

beforeEach(() => {
  jest.useFakeTimers()
  resetStore()
})

afterEach(() => {
  jest.runOnlyPendingTimers()
  jest.useRealTimers()
})

describe("usePetAnimationState", () => {
  it("returns the resting visual state it was given", () => {
    const { result } = renderHook(() => usePetAnimationState("sleeping", false))
    expect(result.current.state).toBe("sleeping")
    expect(result.current.oneShot).toBeNull()
  })

  it("plays a queued one-shot then returns to rest", () => {
    const { result } = renderHook(() => usePetAnimationState("idle", false))
    act(() => usePetStore.getState().enqueueOneShot("wave"))
    expect(result.current.oneShot).toBe("wave")
    // wave lasts 0.9s
    act(() => jest.advanceTimersByTime(1000))
    expect(result.current.oneShot).toBeNull()
  })

  it("plays queued one-shots one at a time", () => {
    const { result } = renderHook(() => usePetAnimationState("idle", false))
    act(() => {
      usePetStore.getState().enqueueOneShot("wave")
      usePetStore.getState().enqueueOneShot("happy")
    })
    expect(result.current.oneShot).toBe("wave")
    act(() => jest.advanceTimersByTime(1000))
    expect(result.current.oneShot).toBe("happy")
    act(() => jest.advanceTimersByTime(1000))
    expect(result.current.oneShot).toBeNull()
  })

  it("drains the queue without playing under reduced motion", () => {
    const { result } = renderHook(() => usePetAnimationState("idle", true))
    act(() => {
      usePetStore.getState().enqueueOneShot("wave")
      usePetStore.getState().enqueueOneShot("happy")
    })
    expect(result.current.oneShot).toBeNull()
    expect(usePetStore.getState().oneShotQueue).toEqual([])
  })
})
