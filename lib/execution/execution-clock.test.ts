import {
  getExecutionClockSignal,
  holdExecutionClock,
  holdExecutionClockFor,
  startExecutionClock,
  startManagedExecutionClock,
} from "./execution-clock"

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

describe("execution-clock", () => {
  it("pauses execution time during nested holds and excludes held intervals from elapsedActiveMs", () => {
    const controller = new AbortController()
    const onTimeout = jest.fn()
    const clock = startManagedExecutionClock({
      controller,
      runId: "run_bot_1",
      timeoutMs: 1_000,
      onTimeout,
    })

    jest.advanceTimersByTime(400)
    expect(clock.elapsedActiveMs()).toBe(400)
    expect(clock.remainingExecutionMs()).toBe(600)

    const h1 = holdExecutionClockFor({ parentRunId: "run_bot_1" })
    const h2 = holdExecutionClockFor({ signal: controller.signal })
    jest.advanceTimersByTime(5_000)

    expect(controller.signal.aborted).toBe(false)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(clock.elapsedActiveMs()).toBe(400)
    expect(clock.elapsedHoldMs()).toBe(5_000)

    h1.release()
    jest.advanceTimersByTime(2_000)
    expect(controller.signal.aborted).toBe(false)
    expect(clock.elapsedActiveMs()).toBe(400)
    expect(clock.elapsedHoldMs()).toBe(7_000)

    h2.release()
    // Releasing twice is a no-op.
    h2.release()
    jest.advanceTimersByTime(599)
    expect(controller.signal.aborted).toBe(false)

    jest.advanceTimersByTime(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe("execution-timeout")
    expect(clock.elapsedActiveMs()).toBe(1_000)
    expect(clock.remainingExecutionMs()).toBe(0)
    clock.clear()
  })

  it("enforces cumulative maxHoldMs across separate holds without firing execution timeout", () => {
    const controller = new AbortController()
    const onTimeout = jest.fn()
    const onHoldBudgetExhausted = jest.fn()
    const clock = startManagedExecutionClock({
      controller,
      runId: "run_bot_wait",
      timeoutMs: 5_000,
      maxHoldMs: 1_000,
      onTimeout,
      onHoldBudgetExhausted,
    })

    jest.advanceTimersByTime(200)
    const first = holdExecutionClockFor({ runId: "run_bot_wait" })
    expect(first.remainingHoldMs).toBe(1_000)
    jest.advanceTimersByTime(700)
    first.release()

    jest.advanceTimersByTime(100)
    const second = holdExecutionClockFor({ runId: "run_bot_wait" })
    expect(second.remainingHoldMs).toBe(300)
    jest.advanceTimersByTime(300)

    expect(onHoldBudgetExhausted).toHaveBeenCalledTimes(1)
    expect(onTimeout).not.toHaveBeenCalled()
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe("approval-wait-timeout")
    expect(clock.elapsedActiveMs()).toBe(300)
    expect(clock.elapsedHoldMs()).toBe(1_000)
    second.release()
    clock.clear()
  })

  it("tracks active and hold time even when timeoutMs is unbounded and cleans up runId on clear", () => {
    const controller = new AbortController()
    const onHoldBudgetExhausted = jest.fn()
    const clock = startManagedExecutionClock({
      controller,
      runId: "run_bot_unbounded",
      maxHoldMs: 500,
      onHoldBudgetExhausted,
    })

    expect(clock.remainingExecutionMs()).toBeUndefined()
    jest.advanceTimersByTime(250)
    const hold = holdExecutionClockFor({ parentRunId: "run_bot_unbounded" })
    expect(hold.remainingHoldMs).toBe(500)
    jest.advanceTimersByTime(200)
    hold.release()

    expect(clock.elapsedActiveMs()).toBe(250)
    expect(clock.elapsedHoldMs()).toBe(200)
    expect(getExecutionClockSignal("run_bot_unbounded")).toBe(controller.signal)
    clock.clear()
    expect(getExecutionClockSignal("run_bot_unbounded")).toBeUndefined()
    expect(holdExecutionClockFor({ runId: "run_bot_unbounded" }).remainingHoldMs).toBeUndefined()
  })

  it("preserves legacy startExecutionClock and holdExecutionClock behavior", () => {
    const controller = new AbortController()
    const clock = startExecutionClock(controller, 1_000)
    const release = holdExecutionClock(controller.signal)
    jest.advanceTimersByTime(2_000)
    expect(controller.signal.aborted).toBe(false)
    release()
    jest.advanceTimersByTime(1_000)
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe("execution-timeout")
    clock.clear()
  })
})
