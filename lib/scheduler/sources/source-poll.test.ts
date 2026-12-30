import { startSourcePoll } from "./source-poll"

describe("scheduler source polling", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it("accepts a pushed snapshot and an explicit read even with periodic reads disabled", async () => {
    const first = Promise.withResolvers<string>()
    const read = jest.fn(async () => "fresh").mockReturnValueOnce(first.promise)
    const next = jest.fn()
    const poll = startSourcePoll({ intervalMs: 0, read, next })
    expect(jest.getTimerCount()).toBe(0)
    poll.publish("saved")
    poll.refresh()
    first.resolve("old")
    await jest.advanceTimersByTimeAsync(0)
    expect(next.mock.calls).toEqual([["saved"], ["fresh"]])
    poll.unsubscribe()
    poll.refresh()
    poll.publish("gone")
    expect(read).toHaveBeenCalledTimes(2)
    expect(next).toHaveBeenCalledTimes(2)
  })

  it("keeps a newer failure until a newer success arrives, then cancels the interval", async () => {
    const first = Promise.withResolvers<string>()
    const failure = new Error("query failed")
    const read = jest
      .fn(async () => "fresh")
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(failure)
    const next = jest.fn()
    const error = jest.fn()
    const poll = startSourcePoll({ intervalMs: 100, maxInFlight: 2, read, next, error })
    await jest.advanceTimersByTimeAsync(100)
    expect(error).toHaveBeenCalledWith(failure)
    first.resolve("old")
    await jest.advanceTimersByTimeAsync(100)
    expect(next.mock.calls).toEqual([["fresh"]])
    poll.unsubscribe()
    expect(jest.getTimerCount()).toBe(0)
  })
})
