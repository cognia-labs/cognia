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
    act(() => jest.advanceTimersByTime(1000))
    expect(result.current.oneShot).toBe("wave")
    act(() => result.current.onActionEnd())
    expect(result.current.oneShot).toBeNull()
  })

  it("plays queued one-shots one at a time", () => {
    const { result } = renderHook(() => usePetAnimationState("idle", false))
    act(() => {
      usePetStore.getState().enqueueOneShot("wave")
      usePetStore.getState().enqueueOneShot("happy")
    })
    expect(result.current.oneShot).toBe("wave")
    act(() => result.current.onActionEnd())
    expect(result.current.oneShot).toBe("happy")
    act(() => result.current.onActionEnd())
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

describe("renderer-driven actions", () => {
  it("holds a clip until it ends and ignores a late completion from the previous action", () => {
    const { result } = renderHook(() => usePetAnimationState("idle", false))
    act(() => usePetStore.getState().enqueueOneShot("petted"))
    act(() => jest.advanceTimersByTime(5100))
    expect(result.current.oneShot).toBe("petted")
    const old = result.current.onActionEnd
    act(() => old())
    act(() => usePetStore.getState().enqueueOneShot("happy"))
    act(() => old())
    expect(result.current.oneShot).toBe("happy")
    act(() => result.current.onActionEnd())
    expect(result.current.oneShot).toBeNull()
  })
  it.each(["waiting", "error"] as const)(
    "interrupts for %s without replaying stale taps",
    (state) => {
      const { result, rerender } = renderHook(
        (s: "waiting" | "error" | "idle") => usePetAnimationState(s, false),
        { initialProps: "idle" as "idle" | "waiting" | "error" }
      )
      act(() => {
        usePetStore.getState().enqueueOneShot("love")
        usePetStore.getState().enqueueOneShot("petted")
      })
      rerender(state)
      expect(result.current.oneShot).toBeNull()
      rerender("idle")
      expect(result.current.oneShot).toBeNull()
    }
  )
  it("drops automatic actions in quiet mode while allowing direct petting", () => {
    const { result, rerender } = renderHook(
      (s: "idle" | "sleeping") => usePetAnimationState(s, false),
      { initialProps: "idle" as "idle" | "sleeping" }
    )
    act(() => usePetStore.getState().enqueueOneShot("wave", "unread"))
    rerender("sleeping")
    expect(result.current.oneShot).toBeNull()
    act(() => usePetStore.getState().enqueueOneShot("love"))
    expect(result.current.oneShot).toBe("love")
  })
})

it("keeps a directional step in the renderer queue until its own clip ends", () => {
  const { result } = renderHook(() => usePetAnimationState("idle"))
  act(() => usePetStore.getState().enqueueOneShot("runLeft"))
  expect(result.current.oneShot).toBeNull()
  expect(result.current.walking).toBe("left")
  act(() => result.current.onActionEnd())
  expect(result.current.walking).toBeUndefined()
})
it("drops an automatic wave as soon as speech begins", () => {
  const { result, rerender } = renderHook(
    (speaking: boolean) => usePetAnimationState("idle", false, { speaking }),
    { initialProps: false }
  )
  act(() => usePetStore.getState().enqueueOneShot("wave", "unread"))
  expect(result.current.oneShot).toBe("wave")
  rerender(true)
  expect(result.current.oneShot).toBeNull()
  expect(usePetStore.getState().oneShotQueue).toEqual([])
})
