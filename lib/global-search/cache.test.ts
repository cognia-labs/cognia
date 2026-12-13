import {
  __globalSearchCacheCountForTesting,
  __resetGlobalSearchCachesForTesting,
  createSearchCache,
  invalidateGlobalSearchCaches,
} from "./cache"

describe("createSearchCache", () => {
  afterEach(() => __resetGlobalSearchCachesForTesting())

  it("loads once within the ttl and shares in-flight loads", async () => {
    let clock = 0
    const loader = jest.fn(async () => ["a"])
    const cache = createSearchCache(loader, { ttlMs: 100, now: () => clock })
    expect(cache.peek()).toBeUndefined()
    const [x, y] = await Promise.all([cache.get(), cache.get()])
    expect(x).toBe(y)
    expect(loader).toHaveBeenCalledTimes(1)
    clock = 50
    await cache.get()
    expect(loader).toHaveBeenCalledTimes(1)
    expect(cache.peek()).toEqual(["a"])
  })

  it("reloads after the ttl and after clear()", async () => {
    let clock = 0
    const loader = jest.fn(async () => clock)
    const cache = createSearchCache(loader, { ttlMs: 100, now: () => clock })
    await cache.get()
    clock = 150
    expect(cache.peek()).toBeUndefined()
    expect(await cache.get()).toBe(150)
    expect(loader).toHaveBeenCalledTimes(2)
    cache.clear()
    await cache.get()
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it("does not cache a rejected load", async () => {
    let fail = true
    const loader = jest.fn(async () => {
      if (fail) throw new Error("boom")
      return "ok"
    })
    const cache = createSearchCache(loader)
    await expect(cache.get()).rejects.toThrow("boom")
    fail = false
    expect(await cache.get()).toBe("ok")
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it("invalidateGlobalSearchCaches clears every cache", async () => {
    const a = createSearchCache(async () => 1)
    const b = createSearchCache(async () => 2)
    await a.get()
    await b.get()
    invalidateGlobalSearchCaches()
    expect(a.peek()).toBeUndefined()
    expect(b.peek()).toBeUndefined()
  })

  // F04: a clear while a load was running, then a new load. The old one
  // settling last used to overwrite the new answer, and its `finally` dropped
  // the newer in-flight load too.
  it("never lets a load from before a clear overwrite the newer answer", async () => {
    const resolvers: ((value: string) => void)[] = []
    const loader = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const cache = createSearchCache(loader)
    const old = cache.get()
    cache.clear()
    const fresh = cache.get()
    resolvers[1]!("new")
    await expect(fresh).resolves.toBe("new")
    resolvers[0]!("old")
    await expect(old).resolves.toBe("old")
    expect(cache.peek()).toBe("new")
    await expect(cache.get()).resolves.toBe("new")
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it("keeps sharing the newer load when an older one settles first", async () => {
    const resolvers: ((value: string) => void)[] = []
    const loader = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const cache = createSearchCache(loader)
    void cache.get()
    cache.clear()
    const fresh = cache.get()
    resolvers[0]!("old")
    await Promise.resolve()
    // Still in flight: a second caller joins it instead of starting a third.
    const joined = cache.get()
    resolvers[1]!("new")
    await expect(fresh).resolves.toBe("new")
    await expect(joined).resolves.toBe("new")
    expect(loader).toHaveBeenCalledTimes(2)
  })

  // F03: short-lived caches were cleared but never left the registry.
  it("dispose takes a cache out of the registry", () => {
    const before = __globalSearchCacheCountForTesting()
    for (let i = 0; i < 100; i++) createSearchCache(async () => i).dispose()
    expect(__globalSearchCacheCountForTesting()).toBe(before)
  })
})
