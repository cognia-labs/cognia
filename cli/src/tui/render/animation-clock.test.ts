/** @jest-environment node */
import { AnimationClock, FRAME_SHARE_WINDOW_MS } from "./animation-clock"

describe("AnimationClock", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("runs one timer per cadence no matter how many subscribers", () => {
    const clock = new AnimationClock()
    const a = jest.fn()
    const b = jest.fn()
    const stopA = clock.subscribe(80, a)
    const stopB = clock.subscribe(80, b)
    expect(clock.timerCount).toBe(1)
    jest.advanceTimersByTime(80)
    // The point of sharing: both saw the same frame, so they cannot drift apart.
    expect(a).toHaveBeenCalledWith(1)
    expect(b).toHaveBeenCalledWith(1)
    stopA()
    stopB()
  })

  it("keeps different cadences on their own timers", () => {
    const clock = new AnimationClock()
    const fast = jest.fn()
    const slow = jest.fn()
    clock.subscribe(80, fast)
    clock.subscribe(320, slow)
    expect(clock.timerCount).toBe(2)
    jest.advanceTimersByTime(320)
    expect(fast).toHaveBeenCalledTimes(4)
    expect(slow).toHaveBeenCalledTimes(1)
    clock.stopAll()
  })

  it("stops the timer when the last subscriber leaves, and restarts from frame 0", () => {
    const clock = new AnimationClock()
    const stop = clock.subscribe(80, jest.fn())
    jest.advanceTimersByTime(240)
    expect(clock.tick(80)).toBe(3)
    stop()
    expect(clock.timerCount).toBe(0)
    // A resting session must cost nothing, and the next animation should open on
    // its first frame rather than wherever the previous one happened to stop.
    expect(clock.tick(80)).toBe(0)
    const again = jest.fn()
    clock.subscribe(80, again)
    jest.advanceTimersByTime(80)
    expect(again).toHaveBeenCalledWith(1)
    clock.stopAll()
  })

  it("keeps ticking the other subscribers when one unsubscribes", () => {
    const clock = new AnimationClock()
    const stay = jest.fn()
    clock.subscribe(80, stay)
    const stop = clock.subscribe(80, jest.fn())
    stop()
    jest.advanceTimersByTime(80)
    expect(stay).toHaveBeenCalledWith(1)
    expect(clock.timerCount).toBe(1)
    clock.stopAll()
  })

  it("survives a listener that unsubscribes from inside its own tick", () => {
    const clock = new AnimationClock()
    const later = jest.fn()
    const stop = clock.subscribe(80, () => stop())
    clock.subscribe(80, later)
    expect(() => jest.advanceTimersByTime(80)).not.toThrow()
    expect(later).toHaveBeenCalledWith(1)
    clock.stopAll()
  })

  it("does not hold the process open", () => {
    const clock = new AnimationClock()
    const unref = jest.fn()
    const spy = jest.spyOn(global, "setTimeout").mockReturnValue({ unref } as never)
    clock.subscribe(80, jest.fn())
    expect(unref).toHaveBeenCalled()
    spy.mockRestore()
    clock.stopAll()
  })
})

describe("AnimationClock — sharing frames", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())
  const W = FRAME_SHARE_WINDOW_MS

  it("runs a tick due within the window in the frame being drawn", () => {
    const clock = new AnimationClock()
    const listener = jest.fn()
    clock.subscribe(80, listener)
    jest.advanceTimersByTime(80 - W)
    clock.joinFrame()
    // Synchronously, so the update joins the commit the caller is making.
    expect(listener).toHaveBeenCalledWith(1)
    // The schedule holds: no second tick at 80, the next one at 160.
    jest.advanceTimersByTime(W)
    expect(listener).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(80)
    expect(listener).toHaveBeenLastCalledWith(2)
    clock.stopAll()
  })

  it("leaves a tick further off than the window to its own time", () => {
    const clock = new AnimationClock()
    const listener = jest.fn()
    clock.subscribe(80, listener)
    jest.advanceTimersByTime(80 - W - 1)
    clock.joinFrame()
    expect(listener).not.toHaveBeenCalled()
    clock.stopAll()
  })

  it("waits for the next frame while frames are arriving", () => {
    const clock = new AnimationClock()
    const listener = jest.fn()
    clock.subscribe(80, listener)
    jest.advanceTimersByTime(55)
    clock.joinFrame()
    // Due at 80, with a frame 25 ms ago: the tick waits for the next frame.
    jest.advanceTimersByTime(25)
    expect(listener).not.toHaveBeenCalled()
    jest.advanceTimersByTime(8)
    clock.joinFrame()
    expect(listener).toHaveBeenCalledWith(1)
    clock.stopAll()
  })

  it("ticks at the end of the window when no frame comes", () => {
    const clock = new AnimationClock()
    const listener = jest.fn()
    clock.subscribe(80, listener)
    jest.advanceTimersByTime(55)
    clock.joinFrame()
    jest.advanceTimersByTime(80 + W - 55 - 1)
    expect(listener).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(listener).toHaveBeenCalledWith(1)
    clock.stopAll()
  })

  it("keeps the cadence on average while frames carry the ticks", () => {
    const clock = new AnimationClock()
    const listener = jest.fn()
    const elapsed = jest.fn()
    clock.subscribe(80, listener)
    clock.subscribe(1000, elapsed)
    // A reply streams a frame every 33 ms for two seconds.
    for (let t = 0; t < 2000; t += 33) {
      jest.advanceTimersByTime(33)
      clock.joinFrame()
    }
    jest.advanceTimersByTime(2000 - Math.floor(2000 / 33) * 33)
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(24)
    expect(listener.mock.calls.length).toBeLessThanOrEqual(25)
    // Two seconds are two elapsed ticks, however frames moved them.
    expect(elapsed).toHaveBeenCalledTimes(2)
    clock.stopAll()
  })

  it("resumes from now after a stall instead of replaying missed ticks", () => {
    let now = 0
    const clock = new AnimationClock({ now: () => now })
    const listener = jest.fn()
    clock.subscribe(80, listener)
    // The event loop was blocked for half a second; the timer fires late once.
    now = 500
    jest.advanceTimersByTime(80)
    expect(listener).toHaveBeenCalledTimes(1)
    now = 579
    jest.advanceTimersByTime(79)
    expect(listener).toHaveBeenCalledTimes(1)
    now = 580
    jest.advanceTimersByTime(1)
    expect(listener).toHaveBeenLastCalledWith(2)
    clock.stopAll()
  })
})
