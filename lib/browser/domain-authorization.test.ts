const listAll = jest.fn()
type Observer = { next: (value: unknown) => void; error: (error: unknown) => void }
const observers: Observer[] = []
const unsubscribe = jest.fn()
const liveQuery = jest.fn((query: () => unknown) => {
  void query
  return {
    subscribe: (observer: Observer) => {
      observers.push(observer)
      return { unsubscribe }
    },
  }
})
jest.mock("dexie", () => {
  const actual = jest.requireActual("dexie")
  const Base = actual.default
  class MockDexie extends Base {
    static liveQuery(query: () => unknown) {
      return liveQuery(query)
    }
  }
  return { ...actual, __esModule: true, default: MockDexie }
})
jest.mock("@/lib/db/browser-profiles", () => ({
  listAllBrowserDomainGrants: () => listAll(),
  normalizeBrowserGrantDomain: jest.requireActual("@/lib/db/browser-profiles")
    .normalizeBrowserGrantDomain,
}))

const listSites = jest.fn(async (): Promise<unknown[]> => [])
jest.mock("@/lib/db/browser-sites", () => ({
  ...jest.requireActual("@/lib/db/browser-sites"),
  listBrowserSites: () => listSites(),
}))

import type { BrowserSite } from "@/lib/db/browser-sites"
import {
  __resetBrowserDomainGrantsForTests,
  isBrowserDomainAuthorized,
  isRoutedToBrowserSite,
  primeBrowserDomainGrants,
  setBrowserDomainGrantSnapshot,
  setBrowserSiteSnapshot,
  stopWatchingBrowserDomainGrants,
  watchBrowserDomainGrants,
} from "./domain-authorization"

beforeEach(() => {
  __resetBrowserDomainGrantsForTests()
  listAll.mockReset()
  liveQuery.mockClear()
  unsubscribe.mockClear()
  observers.length = 0
})

it("authorizes a granted domain and its subdomains", () => {
  setBrowserDomainGrantSnapshot([{ workspaceId: "w1", domain: "example.com" }])
  expect(isBrowserDomainAuthorized("https://example.com/a")).toBe(true)
  expect(isBrowserDomainAuthorized("https://docs.example.com")).toBe(true)
})

it("does not authorize a host that merely ends with the same text", () => {
  setBrowserDomainGrantSnapshot([{ workspaceId: "w1", domain: "example.com" }])
  expect(isBrowserDomainAuthorized("https://notexample.com")).toBe(false)
})

// A connected website's grants say what its own profile may open. Counting them
// for every browser kept a paused site's domain open to everyone (W02).
it("does not let a connected website's grant authorize another browser", () => {
  setBrowserDomainGrantSnapshot([
    { workspaceId: "project-1", domain: "one.dev" },
    { workspaceId: "external-service:browser:abc", domain: "two.dev" },
  ])
  expect(isBrowserDomainAuthorized("https://one.dev")).toBe(true)
  expect(isBrowserDomainAuthorized("https://two.dev")).toBe(false)
})

describe("routes to a connected website's own profile", () => {
  const site = (over: Partial<BrowserSite> = {}, projectId: string | undefined = "project-1") =>
    ({
      status: "connected",
      enabledSurfaces: ["chat", "workflow"],
      providerRef: { allowedDomains: ["shop.test"], projectId },
      ...over,
    }) as unknown as BrowserSite

  it("offers one while a project uses the site, signed in or not", () => {
    setBrowserSiteSnapshot([site()])
    expect(isRoutedToBrowserSite("https://www.shop.test/cart")).toBe(true)
    expect(isRoutedToBrowserSite("https://notshop.test/")).toBe(false)
    setBrowserSiteSnapshot([site({ status: "needs-auth" })])
    expect(isRoutedToBrowserSite("https://shop.test/")).toBe(true)
  })

  it.each<[string, BrowserSite]>([
    ["paused", site({ status: "suspended" })],
    ["without a project", site({}, "")],
    ["switched off for chat", site({ enabledSurfaces: ["workflow"] })],
  ])("withdraws it for a site that is %s", (why, row) => {
    if (why === "without a project") delete row.providerRef.projectId
    setBrowserSiteSnapshot([row])
    expect(isRoutedToBrowserSite("https://shop.test/")).toBe(false)
  })

  it("keeps a grant the project made by itself when the site is paused", () => {
    watchBrowserDomainGrants()
    const grants = [
      { workspaceId: "project-1", domain: "shop.test" },
      { workspaceId: "external-service:browser:abc", domain: "shop.test" },
    ]
    observers[0].next({ grants, sites: [site({ status: "suspended" })] })
    expect(isRoutedToBrowserSite("https://shop.test/")).toBe(false)
    expect(isBrowserDomainAuthorized("https://shop.test/", "project-1")).toBe(true)
  })

  it("is warmed with the grants, and dropped with them", async () => {
    listAll.mockResolvedValue([])
    listSites.mockResolvedValueOnce([site()])
    await primeBrowserDomainGrants()
    expect(isRoutedToBrowserSite("https://shop.test/")).toBe(true)
    observers[0].error(new Error("closed"))
    expect(isRoutedToBrowserSite("https://shop.test/")).toBe(false)
  })
})

it("never authorizes a non-public host", () => {
  setBrowserDomainGrantSnapshot([{ workspaceId: "w1", domain: "example.com" }])
  expect(isBrowserDomainAuthorized("http://localhost:3000")).toBe(false)
  expect(isBrowserDomainAuthorized("http://127.0.0.1:8080")).toBe(false)
  expect(isBrowserDomainAuthorized("not a url")).toBe(false)
})

it("authorizes nothing before the snapshot is warmed", () => {
  expect(isBrowserDomainAuthorized("https://example.com")).toBe(false)
})

it("warms from the database", async () => {
  listAll.mockResolvedValue([{ workspaceId: "w1", domain: "example.com" }])
  await expect(primeBrowserDomainGrants()).resolves.toEqual(["example.com"])
  expect(isBrowserDomainAuthorized("https://example.com")).toBe(true)
})

// No database (headless, first paint): authorizing nothing keeps every public
// origin on the embedded engine, which is the safe direction.
it("authorizes nothing when the database is unavailable", async () => {
  listAll.mockRejectedValue(new Error("no db"))
  await expect(primeBrowserDomainGrants()).resolves.toEqual([])
  expect(isBrowserDomainAuthorized("https://example.com")).toBe(false)
})

describe("live grants (ADR-0201)", () => {
  it("starts one subscription on prime and follows grants and revocations", async () => {
    listAll.mockResolvedValue([])
    await primeBrowserDomainGrants()
    await primeBrowserDomainGrants()
    expect(liveQuery).toHaveBeenCalledTimes(1)
    expect(isBrowserDomainAuthorized("https://example.com")).toBe(false)
    observers[0].next({ grants: [{ workspaceId: "w1", domain: "example.com" }], sites: [] })
    expect(isBrowserDomainAuthorized("https://example.com")).toBe(true)
    observers[0].next({ grants: [], sites: [] })
    expect(isBrowserDomainAuthorized("https://example.com")).toBe(false)
  })

  it("does not start watching when the first read fails", async () => {
    listAll.mockRejectedValue(new Error("no db"))
    await primeBrowserDomainGrants()
    expect(liveQuery).not.toHaveBeenCalled()
  })

  it("authorizes nothing and restarts cleanly after a live read error", () => {
    watchBrowserDomainGrants()
    observers[0].next({ grants: [{ workspaceId: "w1", domain: "example.com" }], sites: [] })
    observers[0].error(new Error("closed"))
    expect(isBrowserDomainAuthorized("https://example.com")).toBe(false)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    watchBrowserDomainGrants()
    expect(liveQuery).toHaveBeenCalledTimes(2)
  })

  it("stops the subscription on request", () => {
    const stop = watchBrowserDomainGrants()
    stop()
    stopWatchingBrowserDomainGrants()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})

test("workspace grants cannot authorize another workspace or a bare suffix", () => {
  setBrowserDomainGrantSnapshot([
    { workspaceId: "one", domain: "a.test" },
    { workspaceId: "two", domain: "test" },
  ])
  expect(isBrowserDomainAuthorized("https://a.test", "one")).toBe(true)
  expect(isBrowserDomainAuthorized("https://a.test", "two")).toBe(false)
})
