/**
 * The strategy exists for one Chromium defect (see the class comment), so the
 * tests pin what avoids it: a hit is read with `Cache.matchAll()` and never
 * with `caches.match()`, whose body the worker has to stream. The browser half
 * lives in `tests/e2e/web/pwa-script-cache.spec.ts`.
 */

import type { StrategyHandler } from "serwist"

const networkFallback = jest.fn<Promise<Response>, [Request, StrategyHandler]>()

jest.mock("serwist", () => ({
  CacheFirst: class {
    readonly cacheName: string
    readonly matchOptions?: CacheQueryOptions
    constructor(options: { cacheName: string; matchOptions?: CacheQueryOptions }) {
      this.cacheName = options.cacheName
      this.matchOptions = options.matchOptions
    }
    _handle(request: Request, handler: StrategyHandler) {
      return networkFallback(request, handler)
    }
  },
}))

import { ScriptCacheFirst } from "./script-cache-first"

type CachedResponseCallback = (param: {
  cacheName: string
  cachedResponse?: Response
  request: Request
}) => Promise<Response | null | undefined>

const request = { url: "https://app.example/_next/static/chunks/a.js" } as Request
const response = (label: string) => ({ label }) as unknown as Response

const matchAll = jest.fn<Promise<Response[]>, [Request, CacheQueryOptions | undefined]>()
const open = jest.fn(async (_name: string) => ({ matchAll }))
const match = jest.fn()
const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")

function handlerWith(callbacks: CachedResponseCallback[] = [], key = request) {
  return {
    event: {},
    getCacheKey: jest.fn(async () => key),
    iterateCallbacks: () => callbacks,
  } as unknown as StrategyHandler
}

beforeAll(() => {
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { open, match } })
})

afterAll(() => {
  if (originalCaches) Object.defineProperty(globalThis, "caches", originalCaches)
  else Reflect.deleteProperty(globalThis, "caches")
})

beforeEach(() => {
  jest.clearAllMocks()
  networkFallback.mockResolvedValue(response("network"))
})

describe("ScriptCacheFirst", () => {
  it("answers a hit from Cache.matchAll and never from caches.match", async () => {
    const cached = response("cached")
    matchAll.mockResolvedValue([cached])
    const strategy = new ScriptCacheFirst({
      cacheName: "next-build-output",
      matchOptions: { ignoreVary: true },
    })

    await expect(strategy._handle(request, handlerWith())).resolves.toBe(cached)

    expect(open).toHaveBeenCalledWith("next-build-output")
    expect(matchAll).toHaveBeenCalledWith(request, { ignoreVary: true })
    expect(match).not.toHaveBeenCalled()
    expect(networkFallback).not.toHaveBeenCalled()
  })

  it("looks the entry up under the plugins' cache key", async () => {
    const key = { url: "https://app.example/key" } as Request
    matchAll.mockResolvedValue([response("cached")])

    await new ScriptCacheFirst({ cacheName: "c" })._handle(request, handlerWith([], key))

    expect(matchAll).toHaveBeenCalledWith(key, undefined)
  })

  it("lets every plugin see the hit, in order", async () => {
    const cached = response("cached")
    const replaced = response("replaced")
    matchAll.mockResolvedValue([cached])
    const first = jest.fn<Promise<Response>, Parameters<CachedResponseCallback>>(
      async () => replaced
    )
    const second = jest.fn<Promise<Response | undefined>, Parameters<CachedResponseCallback>>(
      async ({ cachedResponse }) => cachedResponse
    )

    const result = await new ScriptCacheFirst({ cacheName: "c" })._handle(
      request,
      handlerWith([first, second])
    )

    expect(result).toBe(replaced)
    expect(first.mock.calls[0][0]).toMatchObject({ cacheName: "c", cachedResponse: cached })
    expect(second.mock.calls[0][0].cachedResponse).toBe(replaced)
  })

  it("goes to the network path on a miss", async () => {
    matchAll.mockResolvedValue([])
    const handler = handlerWith()

    const result = await new ScriptCacheFirst({ cacheName: "c" })._handle(request, handler)

    expect(result).toEqual({ label: "network" })
    expect(networkFallback).toHaveBeenCalledWith(request, handler)
  })

  it("goes to the network path when a plugin rejects an expired entry", async () => {
    matchAll.mockResolvedValue([response("expired")])

    const result = await new ScriptCacheFirst({ cacheName: "c" })._handle(
      request,
      handlerWith([async () => null])
    )

    expect(result).toEqual({ label: "network" })
  })
})
