/** @jest-environment node */

import { setDeadlineTimer } from "./long-timer"

const DAY = 24 * 60 * 60_000

describe("setDeadlineTimer", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("holds a deadline past the 32-bit limit of setTimeout", () => {
    const onDeadline = jest.fn()
    setDeadlineTimer(Date.now() + 30 * DAY, onDeadline)

    jest.advanceTimersByTime(30 * DAY - 1)
    expect(onDeadline).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(onDeadline).toHaveBeenCalledTimes(1)
  })

  it("notices within a minute a deadline that passed while the process slept", () => {
    const onDeadline = jest.fn()
    setDeadlineTimer(Date.now() + DAY, onDeadline)

    jest.setSystemTime(Date.now() + 2 * DAY)
    expect(onDeadline).not.toHaveBeenCalled()
    jest.advanceTimersByTime(60_000)
    expect(onDeadline).toHaveBeenCalledTimes(1)
  })

  it("fires a passed deadline asynchronously and stays cancelled", () => {
    const passed = jest.fn()
    setDeadlineTimer(Date.now() - 1, passed)
    expect(passed).not.toHaveBeenCalled()
    jest.advanceTimersByTime(0)
    expect(passed).toHaveBeenCalledTimes(1)

    const cancelled = jest.fn()
    setDeadlineTimer(Date.now() + 5 * 60_000, cancelled)()
    jest.advanceTimersByTime(10 * 60_000)
    expect(cancelled).not.toHaveBeenCalled()
  })
})
