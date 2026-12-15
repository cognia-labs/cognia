import { everyBudget, mapBounded, yieldToMain } from "./pacing"

it("keeps the session importer on the shared bounded mapper", async () => {
  const shared = await import("@/lib/utils/map-bounded")
  expect(mapBounded).toBe(shared.mapBounded)
})

describe("yieldToMain / everyBudget", () => {
  afterEach(() => jest.useRealTimers())

  it("schedules a macrotask yield when the budget is exhausted", async () => {
    jest.useFakeTimers()
    const budget = everyBudget(0) // 0ms budget → every call yields
    const pending = budget()
    // Node has no scheduler.yield → the fallback queued a zero-timeout.
    expect(jest.getTimerCount()).toBeGreaterThan(0)
    jest.runAllTimers()
    await pending
  })

  it("does not yield inside the budget window", async () => {
    jest.useFakeTimers()
    const budget = everyBudget(Number.MAX_SAFE_INTEGER)
    await budget()
    expect(jest.getTimerCount()).toBe(0)
  })

  it("yieldToMain resolves on the fallback path", async () => {
    await expect(yieldToMain()).resolves.toBeUndefined()
  })
})
