import { LruCache } from "./lru"

describe("LruCache", () => {
  it("evicts the least-recently-used key and refreshes recency on get", () => {
    const cache = new LruCache<string, number>({ maxEntries: 2 })
    cache.set("a", 1).set("b", 2)
    expect(cache.get("a")).toBe(1) // "a" is now most recent; "b" is oldest
    cache.set("c", 3)
    expect(cache.has("b")).toBe(false)
    expect(cache.get("a")).toBe(1)
    expect(cache.get("c")).toBe(3)
    expect(cache.size).toBe(2)
  })

  it("expires entries once ttlMs has elapsed", () => {
    let clock = 1_000
    const cache = new LruCache<string, string>({ maxEntries: 4, ttlMs: 500, now: () => clock })
    cache.set("k", "v")
    expect(cache.get("k")).toBe("v")
    clock += 500
    expect(cache.get("k")).toBeUndefined()
    expect(cache.has("k")).toBe(false)
  })

  it("rejects non-positive maxEntries", () => {
    expect(() => new LruCache({ maxEntries: 0 })).toThrow(RangeError)
  })
})
