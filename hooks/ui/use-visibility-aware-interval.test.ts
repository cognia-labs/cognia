/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"
import { useVisibilityAwareInterval } from "./use-visibility-aware-interval"

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  })
  document.dispatchEvent(new Event("visibilitychange"))
}

describe("useVisibilityAwareInterval", () => {
  beforeEach(() => {
    jest.useFakeTimers()
    setDocumentHidden(false)
  })

  afterEach(() => {
    jest.useRealTimers()
    setDocumentHidden(false)
  })

  it("ticks at the configured interval and stops when delayMs becomes null", () => {
    const fn = jest.fn()
    const { rerender } = renderHook(
      ({ delay }: { delay: number | null }) => useVisibilityAwareInterval(fn, delay),
      { initialProps: { delay: 1000 as number | null } }
    )

    act(() => {
      jest.advanceTimersByTime(3000)
    })
    expect(fn).toHaveBeenCalledTimes(3)

    rerender({ delay: null })
    act(() => {
      jest.advanceTimersByTime(3000)
    })
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it("pauses while document.hidden is true and optionally fires on return to visibility", () => {
    const fn = jest.fn()
    renderHook(() => useVisibilityAwareInterval(fn, 1000, { fireOnVisible: true }))

    setDocumentHidden(true)
    act(() => {
      jest.advanceTimersByTime(5000)
    })
    expect(fn).toHaveBeenCalledTimes(0)

    act(() => {
      setDocumentHidden(false)
    })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it("prevents overlapping async ticks until the previous promise settles", async () => {
    let resolveFirst!: () => void
    const fn = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve
        })
    )
    renderHook(() => useVisibilityAwareInterval(fn, 500))

    act(() => {
      jest.advanceTimersByTime(1500)
    })
    expect(fn).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst()
      await Promise.resolve()
    })

    act(() => {
      jest.advanceTimersByTime(500)
    })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it("uses the latest callback without resetting the timer", () => {
    const calls: string[] = []
    const { rerender } = renderHook(
      ({ label }) =>
        useVisibilityAwareInterval(() => {
          calls.push(label)
        }, 1000),
      { initialProps: { label: "v1" } }
    )
    act(() => {
      jest.advanceTimersByTime(600)
    })
    rerender({ label: "v2" })
    act(() => {
      jest.advanceTimersByTime(400)
    })
    expect(calls).toEqual(["v2"])
  })

  it("ignores non-finite delays and recovers from rejected async ticks", async () => {
    const noop = jest.fn()
    renderHook(() => useVisibilityAwareInterval(noop, Number.NaN))
    act(() => {
      jest.advanceTimersByTime(5000)
    })
    expect(noop).not.toHaveBeenCalled()

    const failing = jest
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined)
    renderHook(() => useVisibilityAwareInterval(failing, 500))

    await act(async () => {
      jest.advanceTimersByTime(500)
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      jest.advanceTimersByTime(500)
      await Promise.resolve()
    })
    expect(failing).toHaveBeenCalledTimes(2)
  })
})
