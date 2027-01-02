/**
 * Which rule wins is covered in `app/sw.test.ts`, and opening a page offline in
 * `tests/e2e/web/pwa-offline.spec.ts`.
 */
import type { StrategyHandler } from "serwist"
import {
  isModelCatalogShard,
  isPageDocument,
  pageDocumentPlugin,
  PageNetworkFirst,
} from "./page-documents"

const networkFirst = jest.fn<Promise<Response>, [Request, StrategyHandler]>()
jest.mock("serwist", () => ({
  NetworkFirst: class {
    _handle(request: Request, handler: StrategyHandler) {
      return networkFirst(request, handler)
    }
  },
}))

describe("PageNetworkFirst", () => {
  const request = { url: at("/workflows/approvals?from=bookmark").href } as Request
  const cached = { type: "basic", status: 200 } as Response
  const failed = { type: "error", status: 0 } as Response

  it.each([cached, undefined])(
    "rechecks the route cache on a failed navigation preload (%p)",
    async (hit) => {
      networkFirst.mockResolvedValueOnce(failed)
      const cacheMatch = jest.fn().mockResolvedValue(hit)
      const handler = { cacheMatch } as unknown as StrategyHandler
      await expect(new PageNetworkFirst()._handle(request, handler)).resolves.toBe(hit ?? failed)
      expect(cacheMatch).toHaveBeenCalledWith(request)
    }
  )

  it.each([
    ["basic", 200],
    ["basic", 404],
    ["opaqueredirect", 0],
  ] as const)("keeps a %s response with status %i", async (type, status) => {
    const response = { type, status } as Response
    networkFirst.mockResolvedValueOnce(response)
    const cacheMatch = jest.fn()
    const handler = { cacheMatch } as unknown as StrategyHandler
    await expect(new PageNetworkFirst()._handle(request, handler)).resolves.toBe(response)
    expect(cacheMatch).not.toHaveBeenCalled()
  })
})

function at(path: string) {
  return new URL(path, "https://app.example")
}

describe("isPageDocument", () => {
  const ask = (path: string, destination: RequestDestination, sameOrigin = true) =>
    isPageDocument({ request: { destination }, sameOrigin, url: at(path) })

  it("takes the app's own pages and nothing else", () => {
    expect(ask("/workflows/run?id=a", "document")).toBe(true)
    expect(ask("/workflows/run", "")).toBe(false)
    expect(ask("/embedded", "iframe")).toBe(false)
    expect(ask("/api/export", "document")).toBe(false)
    expect(ask("/workflows", "document", false)).toBe(false)
  })
})

describe("isModelCatalogShard", () => {
  it("takes the catalog's files, not its manifest", () => {
    const ask = (path: string, sameOrigin = true) =>
      isModelCatalogShard({ sameOrigin, url: at(path) })
    expect(ask("/catalog/models-dev/providers/anthropic.json?v=abc")).toBe(true)
    expect(ask("/catalog/models-dev/manifest.json")).toBe(false)
    expect(ask("/catalog/models-dev/providers/anthropic.json", false)).toBe(false)
  })
})

describe("pageDocumentPlugin", () => {
  const event = {} as ExtendableEvent
  const keyOf = (href: string) =>
    pageDocumentPlugin.cacheKeyWillBeUsed!({
      request: { url: href } as Request,
      mode: "write",
      event,
    })

  it("stores every query of a route under one address without the query", async () => {
    await expect(keyOf("https://app.example/pair?code=secret#x")).resolves.toBe(
      "https://app.example/pair"
    )
    await expect(keyOf("https://app.example/")).resolves.toBe("https://app.example/")
  })

  it.each([
    [200, true],
    // What a navigation gets for a redirect.
    [0, false],
    [404, false],
    [500, false],
  ])("stores a %i answer: %s", async (status, stored) => {
    const response = { status } as Response
    const kept = await pageDocumentPlugin.cacheWillUpdate!({
      request: {} as Request,
      response,
      event,
    })
    expect(kept).toBe(stored ? response : null)
  })
})
