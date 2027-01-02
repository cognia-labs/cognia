/**
 * Which runtime-caching route the service worker picks for a URL. Serwist
 * tries the routes in order, so the first matcher that accepts a URL owns it.
 */

interface CapturedRoute {
  matcher: (options: {
    url: URL
    sameOrigin: boolean
    request: { destination: string; headers: Headers }
  }) => boolean
  handler: { strategy: string; cacheName?: string }
}

let routes: CapturedRoute[] = []
let capturedConfig: { skipWaiting?: boolean; clientsClaim?: boolean } = {}
const swMessageListeners: Array<(event: { data: unknown }) => void> = []
const swActivateListeners: Array<(event: { waitUntil: (work: Promise<unknown>) => void }) => void> =
  []
const skipWaitingMock = jest.fn(async () => {})

Object.defineProperty(globalThis, "skipWaiting", {
  configurable: true,
  writable: true,
  value: skipWaitingMock,
})
const origAddEventListener = globalThis.addEventListener?.bind(globalThis)
Object.defineProperty(globalThis, "addEventListener", {
  configurable: true,
  writable: true,
  value: (type: string, listener: EventListenerOrEventListenerObject) => {
    if (type === "message" && typeof listener === "function") {
      swMessageListeners.push(listener as unknown as (event: { data: unknown }) => void)
    }
    if (type === "activate" && typeof listener === "function") {
      swActivateListeners.push(listener as unknown as (typeof swActivateListeners)[number])
    }
    origAddEventListener?.(type, listener)
  },
})

jest.mock("serwist", () => {
  const strategy = (name: string) =>
    class {
      readonly strategy = name
      readonly cacheName?: string
      constructor(options: { cacheName?: string } = {}) {
        this.cacheName = options.cacheName
      }
    }
  return {
    CacheFirst: strategy("CacheFirst"),
    NetworkFirst: strategy("NetworkFirst"),
    NetworkOnly: strategy("NetworkOnly"),
    StaleWhileRevalidate: strategy("StaleWhileRevalidate"),
    ExpirationPlugin: class {},
    Serwist: class {
      constructor(config: {
        runtimeCaching: CapturedRoute[]
        skipWaiting?: boolean
        clientsClaim?: boolean
      }) {
        routes = config.runtimeCaching
        capturedConfig = {
          skipWaiting: config.skipWaiting,
          clientsClaim: config.clientsClaim,
        }
      }
      addEventListeners() {}
    },
  }
})
jest.mock("@serwist/next/worker", () => ({ defaultCache: [] }))
jest.mock("@/lib/pwa/cross-origin-requests", () => ({
  ...jest.requireActual<typeof import("@/lib/pwa/cross-origin-requests")>(
    "@/lib/pwa/cross-origin-requests"
  ),
  deleteStoredCrossOriginAnswers: jest.fn(async () => {}),
}))

import { PageNetworkFirst } from "@/lib/pwa/page-documents"
import { ScriptCacheFirst } from "@/lib/pwa/script-cache-first"

function routeFor(pathname: string) {
  const url = new URL(pathname, "https://app.example")
  const request = { destination: "script", headers: new Headers() }
  return routes.find((route) => route.matcher({ url, sameOrigin: true, request }))?.handler
}

const SHA = "b4c8353ded0d88d2e2009574a29eb4e0c3ff7e942ecdf51ef5f71566a9667f31"

beforeAll(async () => {
  await import("./sw")
})

describe("built-in plugin caching", () => {
  it("serves content-addressed entries and shared assets cache-first", () => {
    expect(routeFor(`/_cognia/builtin-plugins/cognia-browser-tools/${SHA}.cjs`)).toMatchObject({
      strategy: "CacheFirst",
      cacheName: "builtin-plugin-assets",
    })
    expect(routeFor(`/_cognia/builtin-plugins/_shared/pdf.worker.${SHA}.mjs`)).toMatchObject({
      strategy: "CacheFirst",
    })
  })

  // Lazy chunks are named by their source path, so a release that changes a
  // chunk keeps its URL; served cache-first, an updated PWA kept the old bytes
  // and the loader rejected them against the new digest.
  it.each([
    "/_cognia/builtin-plugins/cognia-browser-tools/resources/dist/chunks/heavy.0123456789.cjs",
    "/_cognia/builtin-plugins/cognia-browser-tools/resources/dist/plugin.css",
    `/_cognia/builtin-plugins/cognia-browser-tools/resources/${SHA}.cjs`,
  ])("asks the network first for %s, whose URL survives a release", (pathname) => {
    expect(routeFor(pathname)).toMatchObject({
      strategy: "NetworkFirst",
      cacheName: "builtin-plugin-resources",
    })
  })
})

// Plain `CacheFirst` lets Chromium abort a cached script (see the class).
describe("cached scripts", () => {
  it.each([
    ["/_next/static/chunks/main-0123456789abcdef.js", "next-build-output"],
    [`/_cognia/builtin-plugins/cognia-browser-tools/${SHA}.cjs`, "builtin-plugin-assets"],
  ])("answers %s with ScriptCacheFirst", (pathname, cacheName) => {
    const handler = routeFor(pathname)
    expect(handler).toBeInstanceOf(ScriptCacheFirst)
    expect(handler).toMatchObject({ cacheName })
  })
})

describe("deferred worker activation (HU-01)", () => {
  it("does not force skipWaiting or clientsClaim on open tabs", () => {
    expect(capturedConfig.skipWaiting).toBe(false)
    expect(capturedConfig.clientsClaim).toBe(false)
  })

  it("activates only when explicitly sent SKIP_WAITING", () => {
    skipWaitingMock.mockClear()
    for (const listener of swMessageListeners) listener({ data: { type: "OTHER" } })
    expect(skipWaitingMock).not.toHaveBeenCalled()
    for (const listener of swMessageListeners) listener({ data: { type: "SKIP_WAITING" } })
    expect(skipWaitingMock).toHaveBeenCalledTimes(1)
  })
})

describe("pages and the model catalog", () => {
  const sameOriginRouteFor = (path: string, destination: string) =>
    routes.find((route) =>
      route.matcher({
        url: new URL(path, "https://app.example"),
        sameOrigin: true,
        request: { destination, headers: new Headers() },
      })
    )?.handler

  it("keeps pages in a cache no other file can push them out of", () => {
    const owner = sameOriginRouteFor("/workflows/approvals?id=a", "document")
    expect(owner).toBeInstanceOf(PageNetworkFirst)
    expect(owner).toMatchObject({ strategy: "NetworkFirst", cacheName: "page-documents" })
    expect(routes.filter((route) => route.handler.cacheName === "page-documents")).toHaveLength(1)
  })

  it("stores no copy of the catalog files the database keeps", () => {
    expect(
      sameOriginRouteFor(`/catalog/models-dev/providers/anthropic.json?v=sha256%3A${SHA}`, "")
    ).toMatchObject({ strategy: "NetworkOnly" })
  })
})

describe("requests to other origins", () => {
  const crossOriginRouteFor = (href: string, destination: string) =>
    routes.find((route) =>
      route.matcher({
        url: new URL(href),
        sameOrigin: false,
        request: { destination, headers: new Headers() },
      })
    )?.handler

  // The paths of the app's own cached files, on a server that is not the app's.
  it.each([
    "https://api.example/v1/items",
    "https://api.example/plugins/list",
    `https://api.example/_cognia/builtin-plugins/some-plugin/${SHA}.cjs`,
  ])("sends %s to the network and keeps no copy", (href) => {
    expect(crossOriginRouteFor(href, "")).toMatchObject({ strategy: "NetworkOnly" })
  })

  it("keeps images from other origins for offline use", () => {
    expect(crossOriginRouteFor("https://cdn.example/avatar.png", "image")).toMatchObject({
      strategy: "StaleWhileRevalidate",
      cacheName: "images",
    })
  })

  it("deletes what an earlier worker stored before it finishes activating", async () => {
    const { deleteStoredCrossOriginAnswers } = await import("@/lib/pwa/cross-origin-requests")
    const work: Promise<unknown>[] = []
    for (const listener of swActivateListeners) listener({ waitUntil: (p) => work.push(p) })
    expect(deleteStoredCrossOriginAnswers).toHaveBeenCalledTimes(1)
    expect(work).toHaveLength(1)
    await expect(work[0]).resolves.toBeUndefined()
  })
})
