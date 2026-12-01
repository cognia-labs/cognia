/**
 * Which runtime-caching route the service worker picks for a URL. Serwist
 * tries the routes in order, so the first matcher that accepts a URL owns it.
 */

interface CapturedRoute {
  matcher: (options: { url: URL; request: { destination: string } }) => boolean
  handler: { strategy: string; cacheName?: string }
}

let routes: CapturedRoute[] = []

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
    StaleWhileRevalidate: strategy("StaleWhileRevalidate"),
    ExpirationPlugin: class {},
    Serwist: class {
      constructor(config: { runtimeCaching: CapturedRoute[] }) {
        routes = config.runtimeCaching
      }
      addEventListeners() {}
    },
  }
})
jest.mock("@serwist/next/worker", () => ({ defaultCache: [] }))

function routeFor(pathname: string) {
  const url = new URL(pathname, "https://app.example")
  return routes.find((route) => route.matcher({ url, request: { destination: "script" } }))?.handler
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
