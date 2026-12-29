/**
 * Which rule wins is covered in `app/sw.test.ts`, and the behavior in a real
 * browser in `tests/e2e/web/pwa-cross-origin.spec.ts`.
 */

const deleteMetadata = jest.fn(async () => {})
const expirationOf = jest.fn((_cacheName: string) => {})

jest.mock("serwist", () => ({
  CacheExpiration: class {
    constructor(cacheName: string) {
      expirationOf(cacheName)
    }
    delete() {
      return deleteMetadata()
    }
  },
}))

import {
  deleteStoredCrossOriginAnswers,
  isUncachedCrossOriginRequest,
} from "./cross-origin-requests"

const deleteCache = jest.fn(async (_cacheName: string) => true)
const originalCaches = Object.getOwnPropertyDescriptor(globalThis, "caches")

beforeAll(() => {
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { delete: deleteCache },
  })
})

afterAll(() => {
  if (originalCaches) Object.defineProperty(globalThis, "caches", originalCaches)
  else Reflect.deleteProperty(globalThis, "caches")
})

beforeEach(() => jest.clearAllMocks())

describe("isUncachedCrossOriginRequest", () => {
  const ask = (destination: RequestDestination, sameOrigin: boolean) =>
    isUncachedCrossOriginRequest({ request: { destination }, sameOrigin })

  // `fetch()` has no destination.
  it.each<RequestDestination>(["", "script", "style", "font", "audio", "video"])(
    "keeps no copy of another origin's %p request",
    (destination) => {
      expect(ask(destination, false)).toBe(true)
    }
  )

  it("leaves images from other origins and everything of the app's own to the other rules", () => {
    expect(ask("image", false)).toBe(false)
    expect(ask("", true)).toBe(false)
    expect(ask("script", true)).toBe(false)
  })
})

describe("deleteStoredCrossOriginAnswers", () => {
  it("deletes the stored answers and the list of their URLs", async () => {
    await deleteStoredCrossOriginAnswers()
    expect(deleteCache.mock.calls).toEqual([["cross-origin"]])
    expect(expirationOf).toHaveBeenCalledWith("cross-origin")
    expect(deleteMetadata).toHaveBeenCalledTimes(1)
  })

  it("still deletes the answers when their URL list cannot be read", async () => {
    deleteMetadata.mockRejectedValueOnce(new Error("no IndexedDB"))
    await expect(deleteStoredCrossOriginAnswers()).rejects.toThrow("no IndexedDB")
    expect(deleteCache).toHaveBeenCalledWith("cross-origin")
  })
})
