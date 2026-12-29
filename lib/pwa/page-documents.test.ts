/**
 * Which rule wins is covered in `app/sw.test.ts`, and opening a page offline in
 * `tests/e2e/web/pwa-install.spec.ts`.
 */
import { isModelCatalogShard, isPageDocument, pageDocumentPlugin } from "./page-documents"

const at = (path: string) => new URL(path, "https://app.example")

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
