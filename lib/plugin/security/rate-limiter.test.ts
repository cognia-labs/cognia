/** @jest-environment jsdom */
/**
 * Tests for PluginRateLimiter
 */

import {
  PluginRateLimiter,
  RateLimitError,
  DEFAULT_RATE_LIMITS,
  RATE_LIMIT_OVERRIDES_STORAGE_KEY,
  getPluginRateLimiter,
  listRateLimits,
  readRateLimitOverrides,
  resetPluginRateLimiter,
  resetRateLimit,
  updateRateLimit,
} from "./rate-limiter"

describe("PluginRateLimiter", () => {
  afterEach(() => {
    resetPluginRateLimiter()
  })

  it("allows requests within capacity", () => {
    const limiter = new PluginRateLimiter({
      test: { capacity: 2, refillPerSecond: 0 },
    })

    expect(() => limiter.check("plugin-a", "test")).not.toThrow()
    expect(() => limiter.check("plugin-a", "test")).not.toThrow()
  })

  it("throws when exceeding capacity", () => {
    const limiter = new PluginRateLimiter({
      test: { capacity: 1, refillPerSecond: 0 },
    })

    limiter.check("plugin-a", "test")
    expect(() => limiter.check("plugin-a", "test")).toThrow(RateLimitError)
  })

  it("refills tokens over time", () => {
    const limiter = new PluginRateLimiter({
      test: { capacity: 1, refillPerSecond: 1 },
    })

    const now = Date.now()
    const nowSpy = jest
      .spyOn(Date, "now")
      .mockReturnValueOnce(now)
      .mockReturnValueOnce(now)
      .mockReturnValueOnce(now)
      .mockReturnValueOnce(now + 1000)

    limiter.check("plugin-a", "test")

    expect(() => limiter.check("plugin-a", "test")).toThrow(RateLimitError)

    expect(() => limiter.check("plugin-a", "test")).not.toThrow()

    nowSpy.mockRestore()
  })

  it("ignores operations without limits", () => {
    const limiter = new PluginRateLimiter(DEFAULT_RATE_LIMITS)

    expect(() => limiter.check("plugin-a", "unknown")).not.toThrow()
  })

  it("resets plugin buckets", () => {
    const limiter = new PluginRateLimiter({
      test: { capacity: 1, refillPerSecond: 0 },
    })

    limiter.check("plugin-a", "test")
    expect(() => limiter.check("plugin-a", "test")).toThrow(RateLimitError)

    limiter.reset("plugin-a")
    expect(() => limiter.check("plugin-a", "test")).not.toThrow()
  })
})

describe("bucket snapshots", () => {
  it("reads untouched keys as full and spent keys with their refill, without moving them", () => {
    const limiter = new PluginRateLimiter({
      a: { capacity: 4, refillPerSecond: 1 },
      b: { capacity: 10, refillPerSecond: 0.5 },
    })
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_000)
    limiter.check("p", "a")
    limiter.check("p", "a")
    limiter.check("p", "a")
    nowSpy.mockRestore()

    expect(limiter.snapshot("p", 1_000)).toEqual([
      { key: "a", capacity: 4, tokens: 1, refillPerSecond: 1, utilization: 0.75 },
      { key: "b", capacity: 10, tokens: 10, refillPerSecond: 0.5, utilization: 0 },
    ])
    expect(limiter.snapshot("p", 2_500)[0]).toMatchObject({ tokens: 2.5, utilization: 0.375 })
    expect(limiter.snapshot("p", 60_000)[0]).toMatchObject({ tokens: 4, utilization: 0 })
    // Reading did not refill the bucket.
    expect(limiter.snapshot("p", 1_000)[0].tokens).toBe(1)
    expect(limiter.snapshot("other", 1_000)[0].tokens).toBe(4)
  })

  it("clamps live buckets when a limit shrinks and notifies observers", () => {
    const limiter = new PluginRateLimiter({ a: { capacity: 10, refillPerSecond: 0 } })
    const listener = jest.fn()
    const unsubscribe = limiter.subscribe(listener)
    limiter.check("p", "a")
    expect(listener).toHaveBeenCalledTimes(1)
    limiter.setLimit("a", { capacity: 3, refillPerSecond: 0 })
    expect(limiter.snapshot("p")[0]).toMatchObject({ capacity: 3, tokens: 3 })
    limiter.resetLimit("a")
    expect(limiter.getLimit("a")).toEqual({ capacity: 10, refillPerSecond: 0 })
    unsubscribe()
    limiter.check("p", "a")
    expect(listener).toHaveBeenCalledTimes(3)
  })
})

describe("persisted overrides", () => {
  beforeEach(() => {
    window.localStorage.clear()
    resetPluginRateLimiter()
  })
  afterEach(() => resetPluginRateLimiter())

  it("saves, applies and lists an override, and resets it to the default", () => {
    updateRateLimit("network:fetch", { capacity: 5, refillPerSecond: 0.25 })

    expect(getPluginRateLimiter().getLimit("network:fetch")).toEqual({
      capacity: 5,
      refillPerSecond: 0.25,
    })
    expect(JSON.parse(window.localStorage.getItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY)!)).toEqual({
      "network:fetch": { capacity: 5, refillPerSecond: 0.25 },
    })
    expect(listRateLimits().find((entry) => entry.key === "network:fetch")).toEqual({
      key: "network:fetch",
      capacity: 5,
      refillPerSecond: 0.25,
      defaultCapacity: DEFAULT_RATE_LIMITS["network:fetch"].capacity,
      defaultRefillPerSecond: DEFAULT_RATE_LIMITS["network:fetch"].refillPerSecond,
      overridden: true,
    })

    resetRateLimit("network:fetch")
    expect(getPluginRateLimiter().getLimit("network:fetch")).toEqual(
      DEFAULT_RATE_LIMITS["network:fetch"]
    )
    expect(window.localStorage.getItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY)).toBeNull()
    expect(listRateLimits().every((entry) => !entry.overridden)).toBe(true)
  })

  it("applies saved overrides when the limiter is created (startup)", () => {
    window.localStorage.setItem(
      RATE_LIMIT_OVERRIDES_STORAGE_KEY,
      JSON.stringify({ "fs:write": { capacity: 2, refillPerSecond: 1 } })
    )
    const limiter = getPluginRateLimiter()
    limiter.check("p", "fs:write")
    limiter.check("p", "fs:write")
    expect(() => limiter.check("p", "fs:write")).toThrow(RateLimitError)
  })

  it("drops unknown keys and out-of-bounds values instead of disabling a limit", () => {
    window.localStorage.setItem(
      RATE_LIMIT_OVERRIDES_STORAGE_KEY,
      JSON.stringify({
        "made:up": { capacity: 5, refillPerSecond: 1 },
        "fs:read": { capacity: 0, refillPerSecond: 1 },
        "fs:write": { capacity: 1.5, refillPerSecond: 1 },
        "fs:delete": { capacity: 3, refillPerSecond: Number.MAX_VALUE },
        "db:query": { capacity: 7, refillPerSecond: 2 },
      })
    )
    expect(readRateLimitOverrides()).toEqual({ "db:query": { capacity: 7, refillPerSecond: 2 } })
    window.localStorage.setItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY, "not json")
    expect(readRateLimitOverrides()).toEqual({})
  })

  it("rejects invalid updates without changing anything", () => {
    expect(() => updateRateLimit("made:up", { capacity: 1, refillPerSecond: 1 })).toThrow(
      RangeError
    )
    expect(() => updateRateLimit("fs:read", { capacity: 0, refillPerSecond: 1 })).toThrow(
      RangeError
    )
    expect(() => updateRateLimit("fs:read", { capacity: 5, refillPerSecond: 0 })).toThrow(
      RangeError
    )
    expect(() => resetRateLimit("made:up")).toThrow(RangeError)
    expect(window.localStorage.getItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY)).toBeNull()
    expect(getPluginRateLimiter().getLimit("fs:read")).toEqual(DEFAULT_RATE_LIMITS["fs:read"])
  })

  it("re-applies overrides another window saved", () => {
    const limiter = getPluginRateLimiter()
    window.localStorage.setItem(
      RATE_LIMIT_OVERRIDES_STORAGE_KEY,
      JSON.stringify({ "ai:chat": { capacity: 3, refillPerSecond: 0.1 } })
    )
    window.dispatchEvent(new StorageEvent("storage", { key: RATE_LIMIT_OVERRIDES_STORAGE_KEY }))
    expect(limiter.getLimit("ai:chat")).toEqual({ capacity: 3, refillPerSecond: 0.1 })

    window.localStorage.removeItem(RATE_LIMIT_OVERRIDES_STORAGE_KEY)
    window.dispatchEvent(new StorageEvent("storage", { key: RATE_LIMIT_OVERRIDES_STORAGE_KEY }))
    expect(limiter.getLimit("ai:chat")).toEqual(DEFAULT_RATE_LIMITS["ai:chat"])
  })
})
